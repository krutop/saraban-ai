/**
 * ระบบสารบรรณอัจฉริยะ (หลายผู้ใช้) — Backend (Google Apps Script)
 * ----------------------------------------------------------------
 * ฐานข้อมูล: Google Sheet ที่ผูกกับสคริปต์นี้ (ชีต Users, Docs, Notifications, Settings, Log)
 * ไฟล์หนังสือ: Google Drive โฟลเดอร์ "Saraban Files"
 * เผยแพร่: Deploy > New deployment > Web app
 *          Execute as: Me   |   Who has access: Anyone
 *
 * ลำดับการเดินหนังสือ
 *   ธุรการลงรับ + เกษียน ① → (มีรอง ผอ.) รอง ผอ. เกษียน ② → ผอ. เกษียน ③
 *   รอง ผอ. ลงรับเอง + เกษียน ② → ผอ. เกษียน ③
 *   ผอ. เกษียนแล้ว → ส่งกลับรอง ผอ. (ถ้ามี) หรือธุรการ → แจ้งผู้เกี่ยวข้อง → เก็บเข้าแฟ้ม
 */

var ROLES = {
  clerk: 'เจ้าหน้าที่ธุรการ',
  deputy: 'รองผู้อำนวยการโรงเรียน',
  director: 'ผู้อำนวยการโรงเรียน',
  staff: 'ครู/บุคลากร'
};

var STAGES = {
  intake: 'รอคัดแยก/ลงทะเบียนรับ',
  rejected: 'ส่งคืนหน่วยงานต้นทาง (ไม่ลงทะเบียน)',
  clerk: 'รอธุรการเกษียน',
  deputy: 'รอรองผู้อำนวยการเกษียน',
  director: 'รอผู้อำนวยการเกษียน',
  returned: 'ผอ. เกษียนแล้ว — รอแจ้งผู้เกี่ยวข้อง',
  distributed: 'แจ้งผู้เกี่ยวข้องแล้ว',
  filed: 'เก็บเข้าแฟ้มแล้ว'
};

// ตามคู่มือการปฏิบัติงานธุรการโรงเรียน (สพฐ.) และระเบียบงานสารบรรณ
var URGENCY = ['', 'ด่วน', 'ด่วนมาก', 'ด่วนที่สุด'];
var SECRECY = ['', 'ปกปิด', 'ลับ', 'ลับมาก', 'ลับที่สุด'];
// ประเภทเรื่องเสนอ (แยกแฟ้มเสนอ) — เรื่องด่วนแยกแฟ้มตามชั้นความเร็ว
var PRESENT_TYPES = ['', 'เพื่อทราบ', 'เพื่อสั่งการ', 'เพื่อพิจารณา'];
// ทะเบียนหนังสือส่ง (รวมหนังสือเวียน "ว" ในลำดับเดียวกัน) / ทะเบียนคำสั่ง — เลขเรียงต่อเนื่องตลอดปีปฏิทิน
var OUT_KINDS = { send: 'ทะเบียนหนังสือส่ง', circular: 'ทะเบียนหนังสือส่ง (หนังสือเวียน)', order: 'ทะเบียนคำสั่ง' };
/** ชุดเลข: หนังสือส่งและหนังสือเวียนใช้ลำดับเดียวกัน */
function series_(kind) { return kind === 'order' ? 'order' : 'send'; }
var INTAKE = { register: 'ลงทะเบียนรับ', direct: 'ไม่ต้องลงทะเบียน — เสนอผู้เกี่ยวข้องโดยตรง', 'return': 'ไม่ถูกต้อง — ส่งคืนต้นทาง' };

var SHEETS = {
  Users: ['id', 'username', 'salt', 'hash', 'name', 'position', 'role', 'isAdmin', 'email',
          'lineUserId', 'telegramChatId', 'signature', 'active', 'bindCode', 'bindCodeExp', 'createdAt'],
  Docs: ['id', 'regNo', 'receivedAt', 'docNo', 'docDate', 'fromAgency', 'toWhom', 'subject', 'urgency',
         'dueDate', 'summary', 'fileId', 'fileName', 'fileMime', 'stage', 'holderRole', 'originRole',
         'createdBy', 'createdByName', 'endorse1', 'endorse2', 'endorse3', 'layout', 'assignees',
         'history', 'updatedAt', 'rev', 'payloadFileId', 'lite', 'deleted', 'attachments',
         'secrecy', 'intake', 'intakeNote', 'presentType'],
  Outgoing: ['id', 'kind', 'seq', 'year', 'number', 'date', 'toWhom', 'subject', 'owner', 'note', 'refDocId',
             'createdBy', 'createdByName', 'createdAt', 'updatedAt', 'cancelled', 'cancelReason', 'deleted', 'deleteReason'],
  Notifications: ['id', 'userId', 'docId', 'title', 'message', 'createdAt', 'readAt'],
  Settings: ['key', 'value'],
  Log: ['time', 'userId', 'userName', 'action', 'docId', 'detail']
};

/** รุ่นของหลังบ้าน — หน้าเว็บใช้ตรวจว่าโรงเรียนต้องอัปเดต Code.gs หรือไม่ (เพิ่มเลขทุกครั้งที่ API เปลี่ยน) */
var BACKEND_VERSION = 11;

var SECRET_SETTING_KEYS = ['lineToken', 'telegramToken', 'geminiKey'];
var GEMINI_DEFAULT_MODEL = 'gemini-3.8-flash';
var OCR_MAX_BYTES = 10 * 1024 * 1024;
var TOKEN_HOURS = 24 * 7;

/* ============================== HTTP ============================== */

function doGet(e) {
  return json_({ ok: true, app: 'saraban-api', time: new Date().toISOString() });
}

function doPost(e) {
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'รูปแบบข้อมูลไม่ถูกต้อง' });
  }
  // LINE webhook (ผูกบัญชี LINE ด้วยรหัส 6 หลัก)
  if (body && Array.isArray(body.events)) {
    try { handleLineWebhook_(body); } catch (err) { log_(null, 'line-webhook-error', '', String(err)); }
    return json_({ ok: true });
  }
  try {
    var result = route_(body);
    return json_({ ok: true, data: result });
  } catch (err) {
    return json_({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

var PUBLIC_ACTIONS = { setupStatus: 1, setupAdmin: 1, login: 1 };
var WRITE_ACTIONS = {
  setupAdmin: 1, createDoc: 1, updateDoc: 1, endorse: 1, saveLayout: 1, distribute: 1, acknowledge: 1,
  fileDoc: 1, markRead: 1, saveDocState: 1, deleteDoc: 1, sendBack: 1, uploadAttachment: 1, deleteAttachment: 1, saveUser: 1, saveSettings: 1, changePassword: 1, saveProfile: 1,
  newBindCode: 1, checkTelegramBind: 1, unbind: 1, testNotify: 1, deleteOutgoing: 1, updateRecv: 1,
  classifyDoc: 1, setActingDirector: 1, issueNumber: 1, updateOutgoing: 1, cancelOutgoing: 1, setStartNumbers: 1
};

function route_(body) {
  var action = String(body.action || '');
  var fn = API[action];
  if (!fn) throw new Error('ไม่รู้จักคำสั่ง: ' + action);
  var user = null;
  if (!PUBLIC_ACTIONS[action]) user = authUser_(body.token);
  if (WRITE_ACTIONS[action]) {
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try { return fn(body, user); } finally { lock.releaseLock(); }
  }
  return fn(body, user);
}

/* ============================== API ============================== */

var API = {};

API.setupStatus = function () {
  var s = getSettings_();
  return {
    needsSetup: readAll_('Users').length === 0,
    schoolName: s.schoolName || '', backendVersion: BACKEND_VERSION,
    hasDeputy: s.hasDeputy !== 'false'
  };
};

API.setupAdmin = function (b) {
  if (readAll_('Users').length) throw new Error('ระบบตั้งค่าผู้ดูแลแล้ว');
  requireFields_(b, ['username', 'password', 'name', 'role']);
  if (!ROLES[b.role]) throw new Error('บทบาทไม่ถูกต้อง');
  if (b.schoolName) setSetting_('schoolName', String(b.schoolName).trim());
  var u = createUser_({
    username: b.username, password: b.password, name: b.name, position: b.position || ROLES[b.role],
    role: b.role, isAdmin: true, email: b.email || ''
  });
  log_(u, 'setup-admin', '', u.username);
  return login_(b.username, b.password);
};

API.login = function (b) {
  requireFields_(b, ['username', 'password']);
  return login_(b.username, b.password);
};

API.me = function (b, user) {
  return { user: publicUser_(user), settings: publicSettings_(), unread: unreadCount_(user.id), directory: directory_() };
};

/** รายชื่อผู้ใช้ทั้งหมด (ไม่มีข้อมูลลับ) สำหรับเติมชื่อบุคลากร 4 กลุ่มในหน้าเว็บ */
function directory_() {
  return readAll_('Users').filter(function (u) { return isTrue_(u.active); }).map(function (u) {
    return { id: u.id, name: u.name, position: u.position, role: u.role };
  });
}

API.listDocs = function (b, user) {
  var docs = readAll_('Docs').filter(function (r) { return !isTrue_(r.deleted); }).map(parseDoc_)
    .filter(function (d) { return canView_(user, d); });
  var box = b.box || 'inbox';
  if (box === 'inbox') docs = docs.filter(function (d) { return isMyTurn_(user, d); });
  docs.sort(function (a, c) { return String(c.updatedAt).localeCompare(String(a.updatedAt)); });
  return docs.map(function (d) {
    var s = docSummary_(d, user);
    if (b.withLite) s.lite = d.lite || '';
    return s;
  });
};

API.getDoc = function (b, user) {
  var d = getDoc_(b.id);
  if (!canView_(user, d)) throw new Error('ไม่มีสิทธิ์เปิดหนังสือฉบับนี้');
  var out = docSummary_(d, user);
  out.endorse1 = d.endorse1; out.endorse2 = d.endorse2; out.endorse3 = d.endorse3;
  out.layout = d.layout; out.history = d.history; out.summary = d.summary; out.assignees = d.assignees;
  out.permissions = permissions_(user, d);
  return out;
};

API.getFile = function (b, user) {
  var d = getDoc_(b.id);
  if (!canView_(user, d)) throw new Error('ไม่มีสิทธิ์เปิดไฟล์นี้');
  if (!d.fileId) return null;
  var blob = DriveApp.getFileById(d.fileId).getBlob();
  return { name: d.fileName, mime: d.fileMime || blob.getContentType(), base64: Utilities.base64Encode(blob.getBytes()) };
};

API.createDoc = function (b, user) {
  if (user.role !== 'clerk' && user.role !== 'deputy') throw new Error('เฉพาะเจ้าหน้าที่ธุรการหรือรองผู้อำนวยการลงรับหนังสือได้');
  if (user.role === 'deputy' && !hasDeputy_()) throw new Error('ระบบตั้งค่าว่าโรงเรียนไม่มีรองผู้อำนวยการ');
  var f = b.fields || {};
  if (!String(f.subject || '').trim()) throw new Error('กรุณากรอกเรื่อง');
  var now = nowIso_();
  var cid = String(b.id || '');
  if (cid && (!/^[A-Za-z0-9_-]{3,64}$/.test(cid) || findRow_('Docs', 'id', cid))) throw new Error('รหัสหนังสือซ้ำหรือไม่ถูกต้อง');
  var d = {
    id: cid || 'D' + Utilities.getUuid().replace(/-/g, '').slice(0, 12),
    regNo: nextRegNo_(),
    receivedAt: now,
    docNo: clean_(f.docNo), docDate: clean_(f.docDate), fromAgency: clean_(f.fromAgency),
    toWhom: clean_(f.toWhom), subject: clean_(f.subject), urgency: pick_(URGENCY, f.urgency), secrecy: pick_(SECRECY, f.secrecy),
    dueDate: clean_(f.dueDate), summary: clean_(f.summary, 4000),
    fileId: '', fileName: '', fileMime: '',
    stage: user.role, holderRole: user.role, originRole: user.role,
    createdBy: user.id, createdByName: user.name,
    endorse1: null, endorse2: null, endorse3: null, layout: {}, assignees: [], history: [],
    updatedAt: now, rev: 1, payloadFileId: '', lite: '', deleted: false
  };
  if (b.payload) {
    d.payloadFileId = savePayload_(d.id, String(b.payload), '');
    d.lite = clean_(b.lite, 48000);
  }
  // intake = 'pending': รับเข้ามาก่อน ยังไม่ออกเลขรับ — รอธุรการคัดแยก (ลงทะเบียน / เสนอโดยตรง / ส่งคืน)
  var pending = b.intake === 'pending';
  if (pending) { d.regNo = ''; d.stage = 'intake'; d.intake = ''; }
  else d.intake = 'register';
  if (b.file && b.file.base64) {
    var saved = saveFile_(b.file, d.regNo || d.id);
    d.fileId = saved.id; d.fileName = saved.name; d.fileMime = saved.mime;
  }
  addHistory_(d, user, pending ? 'รับหนังสือเข้าระบบ — รอคัดแยก' : 'ลงรับหนังสือ ทะเบียนรับเลขที่ ' + d.regNo);
  insertDoc_(d);
  log_(user, 'create', d.id, d.subject);
  return { id: d.id, regNo: d.regNo, rev: d.rev, stage: d.stage, holderRole: d.holderRole };
};

/**
 * คัดแยกหนังสือรับ 3 ทาง ตามขั้นตอนการรับหนังสือ (คู่มือธุรการโรงเรียน สพฐ.)
 *  register — ลงทะเบียนออกเลขรับ แล้วเข้าสายงานเกษียน
 *  direct   — ไม่ต้องลงทะเบียน (เช่น เอกสารประชาสัมพันธ์ จดหมายส่วนบุคคล) เสนอผู้เกี่ยวข้องโดยตรง
 *  return   — ตรวจแล้วไม่ถูกต้อง (ส่งผิดหน่วยงาน ไม่มีผู้ลงนาม) ส่งคืนต้นทาง
 */
API.classifyDoc = function (b, user) {
  var d = getDoc_(b.id);
  if (d.stage !== 'intake' || !isMyTurn_(user, d)) throw new Error('หนังสือฉบับนี้คัดแยกไปแล้ว หรือไม่ได้อยู่ที่ท่าน');
  var kind = String(b.intake || '');
  if (!INTAKE[kind]) throw new Error('กรุณาเลือกวิธีคัดแยกหนังสือ');
  if (b.urgency !== undefined) d.urgency = pick_(URGENCY, b.urgency);
  if (b.secrecy !== undefined) d.secrecy = pick_(SECRECY, b.secrecy);
  if (b.presentType !== undefined) d.presentType = pick_(PRESENT_TYPES, b.presentType);
  var note = clean_(b.note, 1000);
  var cls = classLabel_(d);
  if (kind === 'return' && !note) throw new Error('กรุณาระบุเหตุผลที่ส่งคืน เช่น ส่งผิดหน่วยงาน หรือไม่มีผู้ลงนาม');
  var ids = [], byId = {};
  if (kind === 'direct') {
    readAll_('Users').filter(function (u) { return isTrue_(u.active); }).forEach(function (u) { byId[u.id] = u; });
    ids = (b.userIds || []).map(String).filter(function (id) { return byId[id]; });
    if (!ids.length) throw new Error('กรุณาเลือกผู้ที่จะเสนอหนังสือโดยตรงอย่างน้อย 1 คน');
  }
  d.intake = kind; d.intakeNote = note;
  if (kind === 'register') {
    d.regNo = nextRegNo_();
    d.stage = d.originRole; d.holderRole = d.originRole;
    addHistory_(d, user, 'ลงทะเบียนรับ เลขที่ ' + d.regNo + (cls ? ' (' + cls + ')' : '') + (d.presentType ? ' — เสนอ' + d.presentType.replace(/^เพื่อ/, 'เพื่อ') : ''));
    saveDoc_(d);
    log_(user, 'classify', d.id, 'register ' + d.regNo);
    return { stage: d.stage, holderRole: d.holderRole, regNo: d.regNo, rev: d.rev };
  }
  if (kind === 'return') {
    d.stage = 'rejected';
    addHistory_(d, user, 'ตรวจแล้วไม่ถูกต้อง ส่งคืนต้นทาง — ' + note);
    saveDoc_(d);
    log_(user, 'classify', d.id, 'return ' + note);
    return { stage: d.stage, holderRole: d.holderRole, regNo: '', rev: d.rev };
  }
  d.assignees = ids.map(function (id) {
    return { userId: id, name: byId[id].name, position: byId[id].position, notifiedAt: nowIso_(), ackAt: '' };
  });
  d.stage = 'distributed';
  addHistory_(d, user, 'ไม่ต้องลงทะเบียน — เสนอผู้เกี่ยวข้องโดยตรง ' + ids.length + ' คน' + (note ? ' — ' + note : ''));
  saveDoc_(d);
  var body = 'เรื่อง ' + d.subject + '\nจาก ' + (d.fromAgency || '-') + (note ? '\nหมายเหตุ: ' + note : '') +
    '\n(หนังสือนี้ไม่ต้องลงทะเบียนรับ — เสนอท่านโดยตรง) กรุณาเข้าระบบเพื่อกดรับทราบ';
  var sent = notifyUsers_(ids, 'เสนอหนังสือโดยตรง: ' + d.subject, body, d.id);
  log_(user, 'classify', d.id, 'direct ' + ids.join(','));
  return { stage: d.stage, holderRole: d.holderRole, regNo: '', rev: d.rev, notified: sent };
};

/** ชั้นความเร็ว/ชั้นความลับของหนังสือ เช่น "ด่วนที่สุด · ชั้นความลับ: ลับ" */
function classLabel_(d) {
  return [d.urgency, d.secrecy ? 'ชั้นความลับ: ' + d.secrecy : ''].filter(String).join(' · ');
}

function pick_(list, v) {
  v = String(v || '').trim();
  return list.indexOf(v) === -1 ? '' : v;
}

API.updateDoc = function (b, user) {
  var d = getDoc_(b.id);
  if (!isMyTurn_(user, d) || ['clerk', 'deputy', 'director', 'returned'].indexOf(d.stage) === -1) {
    throw new Error('แก้ไขข้อมูลได้เฉพาะผู้ที่หนังสืออยู่ในมือ');
  }
  var f = b.fields || {};
  ['docNo', 'docDate', 'fromAgency', 'toWhom', 'subject', 'dueDate'].forEach(function (k) {
    if (f[k] !== undefined) d[k] = clean_(f[k]);
  });
  if (f.urgency !== undefined) d.urgency = pick_(URGENCY, f.urgency);
  if (f.secrecy !== undefined) d.secrecy = pick_(SECRECY, f.secrecy);
  if (f.presentType !== undefined) d.presentType = pick_(PRESENT_TYPES, f.presentType);
  if (f.summary !== undefined) d.summary = clean_(f.summary, 4000);
  addHistory_(d, user, 'แก้ไขรายละเอียดหนังสือ');
  saveDoc_(d);
  return true;
};

API.endorse = function (b, user) {
  var d = getDoc_(b.id);
  var level = { clerk: 1, deputy: 2, director: 3 }[d.stage];
  var acting = d.stage === 'director' && isActingDirector_(user);
  if (!level || (d.stage !== user.role && !acting) || !isMyTurn_(user, d)) {
    if (d.stage === 'director' && user.role === 'deputy') throw new Error('รองผู้อำนวยการเกษียนสั่งการแทนผู้อำนวยการได้เฉพาะเมื่อได้รับแต่งตั้งให้รักษาการในตำแหน่งผู้อำนวยการเท่านั้น');
    throw new Error('ยังไม่ถึงขั้นตอนที่ท่านต้องเกษียนหนังสือฉบับนี้');
  }
  var text = String(b.text || '').trim();
  if (!text) throw new Error('กรุณาพิมพ์ข้อความเกษียน');
  var e = {
    level: level, role: acting ? 'director' : user.role, userId: user.id, name: user.name,
    position: acting ? actingPosition_() : (user.position || ROLES[user.role]), acting: acting,
    text: text.slice(0, 3000), option: clean_(b.option), date: clean_(b.date) || thaiDate_(new Date()),
    signature: b.useSignature === false ? '' : (user.signature || ''), at: nowIso_()
  };
  d['endorse' + level] = e;

  var next, msg;
  if (level === 1) {
    next = hasDeputy_() ? 'deputy' : 'director';
  } else if (level === 2) {
    next = 'director';
  } else {
    next = 'returned';
  }
  if (next === 'returned') {
    d.stage = 'returned';
    d.holderRole = returnRole_();
    msg = 'ผู้อำนวยการเกษียนสั่งการแล้ว ส่งกลับ' + ROLES[d.holderRole] + 'เพื่อแจ้งผู้เกี่ยวข้อง';
  } else {
    d.stage = next;
    d.holderRole = next;
    msg = 'เกษียนแล้ว ส่งต่อ' + ROLES[next];
  }
  addHistory_(d, user, 'เกษียนหนังสือระดับ ' + level + (acting ? ' (รักษาการในตำแหน่งผู้อำนวยการ)' : '') + ' — ' + msg);
  saveDoc_(d);

  var targets = holderUsers_(d.holderRole);
  var title = next === 'returned'
    ? 'หนังสือสั่งการแล้ว: ' + d.subject
    : 'มีหนังสือรอท่านเกษียน: ' + d.subject;
  var body = 'ทะเบียนรับ ' + d.regNo + (d.docNo ? ' ที่ ' + d.docNo : '') + '\nเรื่อง ' + d.subject +
    '\nจาก ' + (d.fromAgency || '-') + '\nขั้นตอน: ' + STAGES[d.stage] +
    (next === 'returned' ? '\nคำสั่ง ผอ.: ' + e.text : '');
  var sent = notifyUsers_(targets.map(function (u) { return u.id; }), title, body, d.id);
  log_(user, 'endorse-' + level, d.id, msg);
  return { stage: d.stage, holderRole: d.holderRole, notified: sent, rev: d.rev };
};

API.saveLayout = function (b, user) {
  var d = getDoc_(b.id);
  if (['clerk', 'deputy', 'director'].indexOf(user.role) === -1 || !canView_(user, d)) throw new Error('ไม่มีสิทธิ์จัดตำแหน่งคำเกษียน');
  var lay = b.layout || {};
  var out = {};
  ['1', '2', '3'].forEach(function (k) {
    var p = lay[k];
    if (!p) return;
    out[k] = {
      page: Math.max(1, Math.min(50, Number(p.page) || 1)),
      x: clamp_(p.x), y: clamp_(p.y), w: Math.max(0.12, Math.min(0.9, Number(p.w) || 0.3)),
      fs: Math.max(8, Math.min(28, Number(p.fs) || 16))
    };
  });
  d.layout = out;
  saveDoc_(d);
  return true;
};

API.distribute = function (b, user) {
  var d = getDoc_(b.id);
  if ((d.stage !== 'returned' && d.stage !== 'distributed') || !isMyTurn_(user, d)) {
    throw new Error('แจ้งผู้เกี่ยวข้องได้หลังผู้อำนวยการเกษียนแล้ว โดยผู้ที่หนังสือส่งกลับมาเท่านั้น');
  }
  var ids = (b.userIds || []).map(String);
  if (!ids.length) throw new Error('กรุณาเลือกผู้ที่ต้องแจ้งอย่างน้อย 1 คน');
  var users = readAll_('Users').filter(function (u) { return isTrue_(u.active); });
  var byId = {};
  users.forEach(function (u) { byId[u.id] = u; });
  var existing = {};
  (d.assignees || []).forEach(function (a) { existing[a.userId] = a; });
  ids.forEach(function (id) {
    if (!byId[id]) return;
    if (!existing[id]) {
      existing[id] = { userId: id, name: byId[id].name, position: byId[id].position, notifiedAt: nowIso_(), ackAt: '' };
    } else {
      existing[id].notifiedAt = nowIso_();
    }
  });
  d.assignees = Object.keys(existing).map(function (k) { return existing[k]; });
  d.stage = 'distributed';
  var note = clean_(b.note, 1000);
  addHistory_(d, user, 'แจ้งผู้เกี่ยวข้อง ' + ids.length + ' คน' + (note ? ' — ' + note : ''));
  saveDoc_(d);

  var director = d.endorse3 ? d.endorse3.text : '';
  var title = 'แจ้งหนังสือราชการ: ' + d.subject;
  var body = 'ทะเบียนรับ ' + d.regNo + (d.docNo ? ' ที่ ' + d.docNo : '') + '\nเรื่อง ' + d.subject +
    '\nจาก ' + (d.fromAgency || '-') + (d.dueDate ? '\nกำหนด: ' + d.dueDate : '') +
    (director ? '\nคำสั่งผู้อำนวยการ: ' + director : '') + (note ? '\nหมายเหตุ: ' + note : '') +
    ((d.attachments || []).length ? '\nสิ่งที่ส่งมาด้วย ' + d.attachments.length + ' ไฟล์: ' + d.attachments.map(function (a) { return a.name; }).join(', ') : '') +
    '\nกรุณาเข้าระบบเพื่อกดรับทราบ';
  var recipients = ids.filter(function (id) { return byId[id]; });
  if (b.notifyEndorsers) {
    [d.endorse1, d.endorse2, d.endorse3].forEach(function (e) {
      if (e && e.userId && recipients.indexOf(e.userId) === -1 && e.userId !== user.id) recipients.push(e.userId);
    });
  }
  var sent = notifyUsers_(recipients, title, body, d.id);
  log_(user, 'distribute', d.id, recipients.join(','));
  return { notified: sent, rev: d.rev, stage: d.stage };
};

API.acknowledge = function (b, user) {
  var d = getDoc_(b.id);
  var mine = (d.assignees || []).filter(function (a) { return a.userId === user.id; })[0];
  if (!mine) throw new Error('ท่านไม่ได้อยู่ในรายชื่อผู้รับแจ้งหนังสือฉบับนี้');
  if (!mine.ackAt) {
    mine.ackAt = nowIso_();
    addHistory_(d, user, 'รับทราบหนังสือ');
    saveDoc_(d);
  }
  return { rev: d.rev, ackAt: mine.ackAt };
};

API.fileDoc = function (b, user) {
  var d = getDoc_(b.id);
  if (d.stage !== 'distributed' || !isMyTurn_(user, d)) throw new Error('เก็บเข้าแฟ้มได้หลังแจ้งผู้เกี่ยวข้องแล้ว');
  d.stage = 'filed';
  addHistory_(d, user, 'เก็บหนังสือเข้าแฟ้ม');
  saveDoc_(d);
  return { rev: d.rev, stage: d.stage };
};

/* ---------- ข้อมูลหนังสือเต็มรูปแบบของหน้า index.html (เก็บเป็นไฟล์ JSON ใน Drive) ---------- */

API.getDocState = function (b, user) {
  var d = getDoc_(b.id);
  if (!canView_(user, d)) throw new Error('ไม่มีสิทธิ์เปิดหนังสือฉบับนี้');
  var payload = '';
  if (d.payloadFileId) {
    try { payload = DriveApp.getFileById(d.payloadFileId).getBlob().getDataAsString('UTF-8'); } catch (e) { payload = ''; }
  }
  var out = docSummary_(d, user);
  out.payload = payload;
  out.lite = d.lite || '';
  out.endorse1 = d.endorse1; out.endorse2 = d.endorse2; out.endorse3 = d.endorse3;
  out.assignees = d.assignees; out.history = d.history; out.attachments = d.attachments || [];
  out.permissions = permissions_(user, d);
  return out;
};

/* ---------- ไฟล์สิ่งที่ส่งมาด้วย (หลายไฟล์ต่อหนังสือ เก็บแยกใน Drive) ---------- */
var ATTACH_MIME = /^(application\/pdf|image\/(png|jpeg|jpg|webp|gif)|text\/plain|application\/msword|application\/vnd\.ms-excel|application\/vnd\.ms-powerpoint|application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)|application\/zip|application\/x-zip-compressed)$/;

API.listAttachments = function (b, user) {
  var d = getDoc_(b.id);
  if (!canView_(user, d)) throw new Error('ไม่มีสิทธิ์เปิดหนังสือฉบับนี้');
  return d.attachments || [];
};

API.uploadAttachment = function (b, user) {
  var d = getDoc_(b.id);
  if (!canEdit_(user, d)) throw new Error('ไม่มีสิทธิ์เพิ่มไฟล์ในหนังสือฉบับนี้');
  var f = b.file || {};
  var mime = String(f.mime || '').toLowerCase();
  if (!ATTACH_MIME.test(mime)) throw new Error('ไม่รองรับไฟล์ชนิดนี้ (' + (mime || 'ไม่ทราบชนิด') + ') — ใช้ PDF รูปภาพ Word Excel PowerPoint หรือ ZIP');
  var bytes = Utilities.base64Decode(String(f.base64 || ''));
  if (!bytes.length) throw new Error('ไฟล์ว่าง');
  if (bytes.length > 25 * 1024 * 1024) throw new Error('ไฟล์ใหญ่เกิน 25 MB');
  var list = d.attachments || [];
  if (list.length >= 30) throw new Error('แนบได้ไม่เกิน 30 ไฟล์ต่อหนังสือ');
  var name = String(f.name || 'attachment').replace(/[\\\/:*?"<>|]/g, '_').slice(0, 150);
  var file = driveFolder_().createFile(Utilities.newBlob(bytes, mime, String(d.regNo).replace('/', '-') + '_แนบ_' + name));
  var meta = { id: file.getId(), name: name, mime: mime, size: bytes.length, by: user.name, at: nowIso_(), order: list.length + 1 };
  list.push(meta);
  d.attachments = list;
  addHistory_(d, user, 'แนบไฟล์สิ่งที่ส่งมาด้วย: ' + name);
  saveDocKeepRev_(d);
  return { attachment: meta, attachments: list };
};

API.getAttachment = function (b, user) {
  var d = getDoc_(b.id);
  if (!canView_(user, d)) throw new Error('ไม่มีสิทธิ์เปิดไฟล์นี้');
  var meta = (d.attachments || []).filter(function (a) { return a.id === b.fileId; })[0];
  if (!meta) throw new Error('ไม่พบไฟล์แนบ');
  var blob = DriveApp.getFileById(meta.id).getBlob();
  return { name: meta.name, mime: meta.mime, base64: Utilities.base64Encode(blob.getBytes()) };
};

API.deleteAttachment = function (b, user) {
  var d = getDoc_(b.id);
  if (!canEdit_(user, d)) throw new Error('ไม่มีสิทธิ์ลบไฟล์ในหนังสือฉบับนี้');
  var list = d.attachments || [];
  var meta = list.filter(function (a) { return a.id === b.fileId; })[0];
  if (!meta) throw new Error('ไม่พบไฟล์แนบ');
  try { DriveApp.getFileById(meta.id).setTrashed(true); } catch (e) {}
  d.attachments = list.filter(function (a) { return a.id !== b.fileId; });
  addHistory_(d, user, 'ลบไฟล์สิ่งที่ส่งมาด้วย: ' + meta.name);
  saveDocKeepRev_(d);
  return { attachments: d.attachments };
};

/** บันทึกแถวหนังสือโดยไม่เปลี่ยน rev (การแนบไฟล์ไม่ชนกับการแก้ไขเนื้อหา) */
function saveDocKeepRev_(d) {
  d.updatedAt = nowIso_();
  var row = findRow_('Docs', 'id', d.id);
  if (!row) throw new Error('ไม่พบหนังสือ');
  writeRow_('Docs', row.index, serializeDoc_(d));
}

API.saveDocState = function (b, user) {
  var d = getDoc_(b.id);
  if (!canEdit_(user, d)) throw new Error('ไม่มีสิทธิ์แก้ไขหนังสือฉบับนี้');
  if (b.baseRev !== undefined && Number(b.baseRev) !== Number(d.rev)) {
    throw new Error('CONFLICT: มีผู้อื่นบันทึกหนังสือฉบับนี้ก่อนหน้า ระบบจะโหลดฉบับล่าสุดให้');
  }
  if (b.payload) d.payloadFileId = savePayload_(d.id, String(b.payload), d.payloadFileId);
  if (b.lite !== undefined) d.lite = clean_(b.lite, 48000);
  var f = b.fields || {};
  ['docNo', 'docDate', 'fromAgency', 'toWhom', 'subject', 'dueDate'].forEach(function (k) {
    if (f[k] !== undefined) d[k] = clean_(f[k]);
  });
  if (f.urgency !== undefined) d.urgency = pick_(URGENCY, f.urgency);
  if (f.secrecy !== undefined) d.secrecy = pick_(SECRECY, f.secrecy);
  if (f.presentType !== undefined) d.presentType = pick_(PRESENT_TYPES, f.presentType);
  saveDoc_(d);
  return { rev: d.rev };
};

API.deleteDoc = function (b, user) {
  var d = getDoc_(b.id);
  var own = d.createdBy === user.id && (d.stage === d.originRole || d.stage === 'intake') && !d.endorse1 && !d.endorse2 && !d.endorse3;
  var reason = clean_(b.reason, 500);
  var clerkDel = user.role === 'clerk' && !!reason;  // ธุรการลบรายการในทะเบียนรับได้ โดยต้องระบุเหตุผล
  if (!isTrue_(user.isAdmin) && !own && !clerkDel) throw new Error(user.role === 'clerk' ? 'กรุณาระบุเหตุผลที่ลบหนังสือออกจากทะเบียน' : 'ลบได้เฉพาะผู้ดูแลระบบ ธุรการ หรือผู้ลงรับก่อนเกษียนส่งต่อ');
  var row = findRow_('Docs', 'id', d.id);
  row.obj.deleted = true;
  delete row.obj._row;
  writeRow_('Docs', row.index, row.obj);
  if (d.payloadFileId) { try { DriveApp.getFileById(d.payloadFileId).setTrashed(true); } catch (e) {} }
  log_(user, 'delete', d.id, (d.regNo ? d.regNo + ' ' : '') + d.subject + (reason ? ' — ' + reason : ''));
  return true;
};

API.sendBack = function (b, user) {
  var d = getDoc_(b.id);
  var actingSB = d.stage === 'director' && isActingDirector_(user);
  if ((d.stage !== user.role && !actingSB) || !isMyTurn_(user, d) || (user.role !== 'deputy' && user.role !== 'director')) {
    throw new Error('ส่งกลับได้เฉพาะผู้ที่หนังสืออยู่ในมือ (รอง ผอ. หรือ ผอ.)');
  }
  var target;
  if (d.stage === 'director') target = d.endorse2 || d.originRole === 'deputy' ? 'deputy' : 'clerk';
  else {
    if (d.originRole !== 'clerk') throw new Error('หนังสือฉบับนี้รอง ผอ. ลงรับเอง ไม่มีขั้นธุรการให้ส่งกลับ');
    target = 'clerk';
  }
  var note = clean_(b.note, 1000) || 'ให้ทบทวนคำเกษียน';
  var level = { clerk: 1, deputy: 2 }[target];
  d['endorse' + level] = null; // ผู้รับต้องเกษียนใหม่
  d.stage = target; d.holderRole = target;
  addHistory_(d, user, 'ส่งกลับ' + ROLES[target] + 'ทบทวน — ' + note);
  saveDoc_(d);
  var sent = notifyUsers_(holderUsers_(target).map(function (u) { return u.id; }),
    'หนังสือส่งกลับให้ทบทวน: ' + d.subject,
    'ทะเบียนรับ ' + d.regNo + '\nเรื่อง ' + d.subject + '\nส่งกลับโดย ' + user.name + '\nหมายเหตุ: ' + note, d.id);
  log_(user, 'sendback', d.id, target);
  return { stage: d.stage, holderRole: d.holderRole, rev: d.rev, notified: sent };
};

function canEdit_(user, d) {
  if (isTrue_(user.isAdmin)) return true;
  if (user.role === 'staff') return false;
  return canView_(user, d);
}

function savePayload_(docId, payload, oldFileId) {
  if (payload.length > 45 * 1024 * 1024) throw new Error('ข้อมูลหนังสือใหญ่เกินไป');
  var f = driveFolder_().createFile(Utilities.newBlob(payload, 'application/json', 'doc_' + docId + '.json'));
  if (oldFileId) { try { DriveApp.getFileById(oldFileId).setTrashed(true); } catch (e) {} }
  return f.getId();
}

API.listUsers = function (b, user) {
  var all = readAll_('Users');
  if (isTrue_(user.isAdmin)) return all.map(adminUser_);
  // ผู้ใช้ทั่วไปเห็นเฉพาะรายชื่อสำหรับเลือกผู้รับแจ้ง
  return all.filter(function (u) { return isTrue_(u.active); }).map(function (u) {
    return { id: u.id, name: u.name, position: u.position, role: u.role };
  });
};

API.saveUser = function (b, user) {
  requireAdmin_(user);
  var u = b.user || {};
  if (!ROLES[u.role]) throw new Error('บทบาทไม่ถูกต้อง');
  if (!u.id) {
    requireFields_(u, ['username', 'password', 'name']);
    var created = createUser_(u);
    log_(user, 'user-create', '', created.username);
    return adminUser_(created);
  }
  var row = findRow_('Users', 'id', u.id);
  if (!row) throw new Error('ไม่พบผู้ใช้');
  var cur = row.obj;
  if (u.username && u.username !== cur.username) {
    if (findRow_('Users', 'username', normUsername_(u.username))) throw new Error('ชื่อผู้ใช้นี้มีอยู่แล้ว');
    cur.username = normUsername_(u.username);
  }
  ['name', 'position', 'email'].forEach(function (k) { if (u[k] !== undefined) cur[k] = clean_(u[k]); });
  cur.role = u.role;
  if (u.isAdmin !== undefined) cur.isAdmin = !!u.isAdmin;
  if (u.active !== undefined) cur.active = !!u.active;
  if (cur.id === user.id && (!isTrue_(cur.isAdmin) || !isTrue_(cur.active))) throw new Error('ไม่สามารถยกเลิกสิทธิ์ผู้ดูแลของตัวเองได้');
  if (u.password) {
    if (String(u.password).length < 6) throw new Error('รหัสผ่านต้องยาวอย่างน้อย 6 ตัวอักษร');
    cur.salt = Utilities.getUuid();
    cur.hash = hashPassword_(u.password, cur.salt);
  }
  writeRow_('Users', row.index, cur);
  log_(user, 'user-update', '', cur.username);
  return adminUser_(cur);
};

API.getSettings = function (b, user) {
  requireAdmin_(user);
  var s = getSettings_();
  var out = {};
  Object.keys(s).forEach(function (k) { if (SECRET_SETTING_KEYS.indexOf(k) === -1) out[k] = s[k]; });
  out.hasLineToken = !!s.lineToken;
  out.hasTelegramToken = !!s.telegramToken;
  out.hasGeminiKey = !!s.geminiKey;
  out.geminiModel = s.geminiModel || GEMINI_DEFAULT_MODEL;
  out.driveFolderUrl = s.driveFolderId ? 'https://drive.google.com/drive/folders/' + s.driveFolderId : '';
  return out;
};

API.saveSettings = function (b, user) {
  requireAdmin_(user);
  var s = b.settings || {};
  ['schoolName', 'appUrl', 'telegramBotName', 'lineOaId', 'docCode', 'orderIssuer', 'geminiModel'].forEach(function (k) {
    if (s[k] !== undefined) setSetting_(k, clean_(s[k]));
  });
  ['hasDeputy', 'emailEnabled', 'ocrGemini'].forEach(function (k) {
    if (s[k] !== undefined) setSetting_(k, s[k] ? 'true' : 'false');
  });
  SECRET_SETTING_KEYS.forEach(function (k) {
    if (s[k]) setSetting_(k, String(s[k]).trim());
    if (s['clear_' + k]) setSetting_(k, '');
  });
  log_(user, 'settings', '', '');
  return API.getSettings(b, user);
};

/* ============================== OCR หนังสือสแกน ==============================
 * ลำดับ: Gemini (ถ้าผู้ดูแลเปิดใช้และไม่ใช่หนังสือลับ) → Google Drive OCR
 * ไฟล์ชั่วคราวของ Drive OCR ถูกลบทันทีหลังอ่านข้อความ
 */
API.ocrFile = function (b, user) {
  var data = String(b.data || '').replace(/^data:[^,]*,/, '');
  if (!data) throw new Error('ไม่มีไฟล์สำหรับอ่านข้อความ');
  var mime = String(b.mimeType || '');
  if (!/^(application\/pdf|image\/(png|jpeg|gif|bmp|webp|tiff))$/.test(mime)) throw new Error('OCR รองรับเฉพาะ PDF และรูปภาพ');
  var bytes = Utilities.base64Decode(data);
  if (bytes.length > OCR_MAX_BYTES) throw new Error('ไฟล์ใหญ่เกิน 10 MB สำหรับ OCR บนเซิร์ฟเวอร์');
  var s = getSettings_();
  var errors = [];
  if (s.ocrGemini === 'true' && s.geminiKey && b.useAi !== false) {
    try {
      var g = geminiRead_(s, bytes, mime, b.fileName, b.ownerDepts);
      if (g && g.text) return { engine: 'gemini', text: g.text, fields: g.fields || null, model: g.model };
      errors.push('Gemini: ไม่พบข้อความ');
    } catch (err) { errors.push('Gemini: ' + (err && err.message ? err.message : err)); }
  }
  try {
    var t = driveOcr_(bytes, mime);
    return { engine: 'drive', text: t, warnings: errors };
  } catch (err2) {
    errors.push('Drive OCR: ' + (err2 && err2.message ? err2.message : err2));
  }
  log_(user, 'ocr-error', '', errors.join(' | '));
  throw new Error('อ่านข้อความจากไฟล์สแกนไม่สำเร็จ — ' + errors.join(' | '));
};

function driveOcr_(bytes, mime) {
  // ใช้สิทธิ์ Google Drive เดิมของสคริปต์ (DriveApp) — ไม่ต้องขอสิทธิ์เพิ่ม
  var token = ScriptApp.getOAuthToken();
  var boundary = 'saraban' + Utilities.getUuid().replace(/-/g, '');
  var meta = JSON.stringify({ name: 'saraban-ocr-' + Date.now(), mimeType: 'application/vnd.google-apps.document' });
  var head = Utilities.newBlob('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta +
    '\r\n--' + boundary + '\r\nContent-Type: ' + mime + '\r\n\r\n').getBytes();
  var tail = Utilities.newBlob('\r\n--' + boundary + '--').getBytes();
  var res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&ocrLanguage=th&fields=id', {
    method: 'post', contentType: 'multipart/related; boundary=' + boundary,
    payload: head.concat(bytes).concat(tail),
    headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true
  });
  if (res.getResponseCode() >= 300) throw new Error(driveErr_(res));
  var id = JSON.parse(res.getContentText()).id;
  try {
    var ex = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id + '/export?mimeType=text%2Fplain', {
      headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true
    });
    if (ex.getResponseCode() >= 300) throw new Error(driveErr_(ex));
    var text = ex.getBlob().getDataAsString('UTF-8').replace(/^﻿/, '').replace(/\r\n/g, '\n').trim();
    if (!text) throw new Error('ไม่พบข้อความในไฟล์');
    return text;
  } finally {
    try {
      UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id, { method: 'delete', headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    } catch (e) { try { DriveApp.getFileById(id).setTrashed(true); } catch (e2) {} }
  }
}

function driveErr_(res) {
  var msg = '';
  try { msg = JSON.parse(res.getContentText()).error.message; } catch (e) { msg = res.getContentText().slice(0, 200); }
  if (/has not been used|is disabled|accessNotConfigured/i.test(msg)) {
    return 'ยังไม่ได้เปิด Drive API — ใน Apps Script กด "บริการ +" แล้วเพิ่ม Drive API จากนั้นทำการทำให้ใช้งานได้เวอร์ชันใหม่';
  }
  return 'HTTP ' + res.getResponseCode() + ' ' + msg;
}

function geminiRead_(s, bytes, mime, fileName, ownerDepts) {
  var model = String(s.geminiModel || GEMINI_DEFAULT_MODEL).trim();
  var depts = Array.isArray(ownerDepts) ? ownerDepts.map(String).slice(0, 12) : [];
  var prompt = [
    'คุณเป็นผู้ช่วยงานสารบรรณของโรงเรียนในสังกัดสำนักงานคณะกรรมการการศึกษาขั้นพื้นฐาน',
    'อ่านหนังสือราชการในไฟล์แนบ (ภาพสแกน) แล้วตอบเป็น JSON ตาม schema นี้เท่านั้น:',
    '{"fullText":"","docNo":"","docDate":"","subject":"","to":"","attachment":"","sender":"","senderUnit":"","signer":"","ownerDept":"","mainDueDate":"","mainDueISO":"","laws":[],"summaryActions":[],"complianceNote":"","involvesClause213":false,"deadlines":[{"dateLabel":"","desc":"","hard":false}],"tasks":[{"title":"","recipient":"","due":"","dueISO":""}]}',
    'กติกา:',
    '1) fullText = ข้อความทั้งหมดในหนังสือตามที่ปรากฏ ทีละบรรทัด คงเลขไทยตามต้นฉบับ ไม่สรุป ไม่แก้คำ',
    '2) ช่องอื่นใช้เฉพาะข้อมูลที่ปรากฏในหนังสือ ห้ามเดา ถ้าไม่มีใส่ "" หรือ []',
    '3) docNo ไม่ต้องมีคำว่า "ที่" นำหน้า • ในช่องอื่นนอกจาก fullText ตัวเลขใช้เลขอารบิก • วันที่แบบไทย เช่น 11 พฤศจิกายน 2569',
    '4) mainDueISO และ dueISO ใช้ YYYY-MM-DD ปีคริสต์ศักราช ถ้าเป็นระยะเวลาสัมพัทธ์ใส่ ""',
    depts.length ? '5) ownerDept เลือก 1 ค่าจาก: ' + depts.join(' | ') : '5) ownerDept ใส่ ""',
    '6) senderUnit = ส่วนงานเจ้าของเรื่องและเบอร์โทรท้ายหนังสือ • signer = ชื่อและตำแหน่งผู้ลงนาม',
    '7) summaryActions = สิ่งที่โรงเรียนต้องปฏิบัติ 1-6 ข้อ • tasks = งานที่ต้องจัดส่ง/รายงาน 1 รายการต่อ 1 หน่วยงานปลายทาง',
    '8) laws = ระเบียบ กฎหมาย คำสั่ง หรือหนังสือสั่งการที่อ้างถึง • deadlines = กำหนดเวลาทุกจุด hard=true เมื่อระบุวันแน่นอน',
    '9) involvesClause213 = true เฉพาะเรื่องแต่งตั้งผู้ตรวจสอบพัสดุประจำปีตามระเบียบกระทรวงการคลังฯ ข้อ 213',
    'ชื่อไฟล์: ' + String(fileName || '').slice(0, 120)
  ].join('\n');
  var res = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-goog-api-key': s.geminiKey },
    payload: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: mime, data: Utilities.base64Encode(bytes) } }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0 }
    })
  });
  var code = res.getResponseCode();
  if (code >= 300) {
    var m = '';
    try { m = JSON.parse(res.getContentText()).error.message; } catch (e) { m = res.getContentText().slice(0, 200); }
    if (code === 404) m = 'ไม่พบโมเดล "' + model + '" — ผู้ดูแลระบบเปลี่ยนชื่อโมเดลได้ในหน้าตั้งค่า';
    throw new Error('HTTP ' + code + ' ' + m);
  }
  var j = JSON.parse(res.getContentText());
  var parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
  var raw = parts.map(function (p) { return p.text || ''; }).join('').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  var obj = JSON.parse(raw);
  var text = String(obj.fullText || '').trim();
  delete obj.fullText;
  return { text: text, fields: obj, model: model };
}

API.changePassword = function (b, user) {
  requireFields_(b, ['oldPassword', 'newPassword']);
  if (hashPassword_(b.oldPassword, user.salt) !== user.hash) throw new Error('รหัสผ่านเดิมไม่ถูกต้อง');
  if (String(b.newPassword).length < 6) throw new Error('รหัสผ่านใหม่ต้องยาวอย่างน้อย 6 ตัวอักษร');
  var row = findRow_('Users', 'id', user.id);
  row.obj.salt = Utilities.getUuid();
  row.obj.hash = hashPassword_(b.newPassword, row.obj.salt);
  writeRow_('Users', row.index, row.obj);
  return true;
};

API.saveProfile = function (b, user) {
  var row = findRow_('Users', 'id', user.id);
  var u = row.obj;
  if (b.email !== undefined) u.email = clean_(b.email);
  if (b.position !== undefined) u.position = clean_(b.position);
  if (b.signature !== undefined) {
    var sig = String(b.signature || '');
    if (sig && !/^data:image\/(png|jpeg);base64,/.test(sig)) throw new Error('ไฟล์ลายเซ็นไม่ถูกต้อง');
    if (sig.length > 48000) throw new Error('ไฟล์ลายเซ็นใหญ่เกินไป กรุณาวาดใหม่หรือใช้ภาพที่เล็กลง');
    u.signature = sig;
  }
  writeRow_('Users', row.index, u);
  return publicUser_(u);
};

API.newBindCode = function (b, user) {
  var row = findRow_('Users', 'id', user.id);
  var code = String(Math.floor(100000 + Math.random() * 900000));
  row.obj.bindCode = code;
  row.obj.bindCodeExp = new Date(Date.now() + 30 * 60000).toISOString();
  writeRow_('Users', row.index, row.obj);
  var s = getSettings_();
  return { code: code, telegramBotName: s.telegramBotName || '', lineOaId: s.lineOaId || '' };
};

API.checkTelegramBind = function (b, user) {
  var s = getSettings_();
  if (!s.telegramToken) throw new Error('ผู้ดูแลระบบยังไม่ได้ตั้งค่า Telegram Bot');
  var row = findRow_('Users', 'id', user.id);
  var u = row.obj;
  if (!u.bindCode || new Date(u.bindCodeExp) < new Date()) throw new Error('รหัสหมดอายุ กรุณาขอรหัสใหม่');
  var res = UrlFetchApp.fetch('https://api.telegram.org/bot' + s.telegramToken + '/getUpdates?limit=100',
    { muteHttpExceptions: true });
  var data = JSON.parse(res.getContentText() || '{}');
  if (!data.ok) throw new Error('เชื่อมต่อ Telegram ไม่ได้: ' + (data.description || res.getResponseCode()));
  var found = null;
  (data.result || []).forEach(function (upd) {
    var m = upd.message || upd.channel_post;
    if (m && m.text && m.text.indexOf(u.bindCode) !== -1) found = m.chat.id;
  });
  if (!found) return { bound: false };
  u.telegramChatId = String(found);
  u.bindCode = ''; u.bindCodeExp = '';
  writeRow_('Users', row.index, u);
  sendTelegram_(s.telegramToken, found, 'ผูกบัญชีระบบสารบรรณกับ ' + u.name + ' เรียบร้อยแล้ว');
  return { bound: true };
};

API.unbind = function (b, user) {
  var row = findRow_('Users', 'id', user.id);
  if (b.channel === 'line') row.obj.lineUserId = '';
  if (b.channel === 'telegram') row.obj.telegramChatId = '';
  writeRow_('Users', row.index, row.obj);
  return publicUser_(row.obj);
};

API.testNotify = function (b, user) {
  return notifyUsers_([user.id], 'ทดสอบการแจ้งเตือน', 'ข้อความทดสอบจากระบบสารบรรณ ถึง ' + user.name, '');
};

API.listNotifications = function (b, user) {
  return readAll_('Notifications')
    .filter(function (n) { return n.userId === user.id; })
    .sort(function (a, c) { return String(c.createdAt).localeCompare(String(a.createdAt)); })
    .slice(0, 50);
};

API.markRead = function (b, user) {
  var sh = sheet_('Notifications');
  var rows = sh.getDataRange().getValues();
  var head = rows[0];
  var iId = head.indexOf('id'), iUser = head.indexOf('userId'), iRead = head.indexOf('readAt'), iDoc = head.indexOf('docId');
  var now = nowIso_();
  for (var r = 1; r < rows.length; r++) {
    if (rows[r][iUser] !== user.id || rows[r][iRead]) continue;
    if (b.all || rows[r][iId] === b.id || (b.docId && rows[r][iDoc] === b.docId)) {
      sh.getRange(r + 1, iRead + 1).setValue(now);
    }
  }
  return unreadCount_(user.id);
};

/* ============================== สิทธิ์และลำดับงาน ============================== */

function hasDeputy_() {
  return getSettings_().hasDeputy !== 'false';
}

function returnRole_() {
  return hasDeputy_() && usersByRole_('deputy').length ? 'deputy' : 'clerk';
}

function isMyTurn_(user, d) {
  if (user.role === 'staff') {
    return (d.assignees || []).some(function (a) { return a.userId === user.id && !a.ackAt; });
  }
  if (d.stage === 'filed' || d.stage === 'rejected') return false;
  if (d.holderRole === 'director' && isActingDirector_(user)) return true;
  return d.holderRole === user.role;
}

/** รองผู้อำนวยการที่ได้รับแต่งตั้งให้รักษาการในตำแหน่งผู้อำนวยการ (กรณีเดียวที่เกษียนแทน ผอ. ได้) */
function isActingDirector_(user) {
  if (!user || user.role !== 'deputy') return false;
  var id = getSettings_().actingDirectorId || '';
  return !!id && id === user.id;
}

function actingPosition_() {
  var school = getSettings_().schoolName || '';
  return 'รักษาการในตำแหน่งผู้อำนวยการ' + (school ? (/^โรงเรียน/.test(school) ? school : 'โรงเรียน' + school) : 'โรงเรียน');
}

/** ผู้ใช้ที่ต้องรับแจ้งเมื่อหนังสืออยู่ที่บทบาทนี้ (รวมผู้รักษาการ ผอ.) */
function holderUsers_(role) {
  var list = usersByRole_(role);
  if (role === 'director') {
    var id = getSettings_().actingDirectorId || '';
    if (id) readAll_('Users').forEach(function (u) {
      if (u.id === id && u.role === 'deputy' && isTrue_(u.active) && !list.some(function (x) { return x.id === u.id; })) list.push(u);
    });
  }
  return list;
}

function canView_(user, d) {
  // หนังสือชั้นความลับ: เปิดได้เฉพาะผู้อยู่ในสายงานหรือผู้ได้รับมอบ — สิทธิ์ผู้ดูแลระบบไม่ครอบคลุม
  if (isTrue_(user.isAdmin) && !d.secrecy) return true;
  var involved = (d.assignees || []).some(function (a) { return a.userId === user.id; });
  if (involved) return true;
  switch (user.role) {
    case 'clerk':
      return true; // ธุรการดูแลทะเบียนหนังสือรับทั้งหมด
    case 'deputy':
      if (d.stage === 'intake' || d.stage === 'rejected') return d.originRole === 'deputy';
      if (isActingDirector_(user) && (d.stage === 'director' || !!d.endorse3)) return true;
      return d.originRole === 'deputy' || !!d.endorse2 || d.holderRole === 'deputy';
    case 'director':
      if (d.stage === 'intake' || d.stage === 'rejected') return false;
      return d.stage === 'director' || !!d.endorse3;
    default:
      return false;
  }
}

function permissions_(user, d) {
  var turn = isMyTurn_(user, d);
  var level = { clerk: 1, deputy: 2, director: 3 }[user.role];
  var actingP = d.stage === 'director' && isActingDirector_(user);
  if (actingP) level = 3;
  return {
    endorse: turn && (d.stage === user.role || actingP),
    level: level || 0,
    edit: turn && ['clerk', 'deputy', 'director', 'returned'].indexOf(d.stage) !== -1 && user.role !== 'staff',
    layout: !!level,
    distribute: turn && (d.stage === 'returned' || d.stage === 'distributed') && user.role !== 'staff',
    file: turn && d.stage === 'distributed' && user.role !== 'staff',
    acknowledge: (d.assignees || []).some(function (a) { return a.userId === user.id && !a.ackAt; }),
    print: true
  };
}

function docSummary_(d, user) {
  var ack = (d.assignees || []).filter(function (a) { return a.ackAt; }).length;
  return {
    id: d.id, regNo: d.regNo, receivedAt: d.receivedAt, docNo: d.docNo, docDate: d.docDate,
    fromAgency: d.fromAgency, toWhom: d.toWhom, subject: d.subject, urgency: d.urgency, dueDate: d.dueDate,
    secrecy: d.secrecy || '', intake: d.intake || '', intakeNote: d.intakeNote || '', presentType: d.presentType || '',
    fileName: d.fileName, fileMime: d.fileMime, hasFile: !!d.fileId,
    stage: d.stage, stageLabel: STAGES[d.stage] || d.stage, holderRole: d.holderRole,
    holderLabel: d.stage === 'distributed' || d.stage === 'filed' || d.stage === 'rejected' ? '' : ROLES[d.holderRole],
    originRole: d.originRole, createdByName: d.createdByName, updatedAt: d.updatedAt,
    myTurn: isMyTurn_(user, d), assigneeCount: (d.assignees || []).length, ackCount: ack, rev: Number(d.rev) || 0,
    attachmentCount: (d.attachments || []).length,
    myAck: ((d.assignees || []).filter(function (a) { return a.userId === user.id; })[0] || {}).ackAt || '',
    levels: [!!d.endorse1, !!d.endorse2, !!d.endorse3]
  };
}

/* ============================== การแจ้งเตือน ============================== */

function notifyUsers_(userIds, title, message, docId) {
  var s = getSettings_();
  var users = readAll_('Users');
  var link = s.appUrl ? s.appUrl + (docId ? (s.appUrl.indexOf('?') === -1 ? '?' : '&') + 'doc=' + docId : '') : '';
  var report = [];
  var seen = {};
  var doc = null;
  if (docId) { try { doc = getDoc_(docId); } catch (e) { doc = null; } }
  if (doc && doc.urgency && title.indexOf('[' + doc.urgency + ']') !== 0) title = '[' + doc.urgency + '] ' + title;
  // หนังสือชั้นความลับ: อีเมล/LINE/Telegram ไม่ส่งเนื้อหา แจ้งให้เข้าระบบเปิดอ่านเท่านั้น
  var extTitle = title, extMessage = message;
  if (doc && doc.secrecy) {
    extTitle = (doc.urgency ? '[' + doc.urgency + '] ' : '') + 'มีหนังสือชั้นความลับ (' + doc.secrecy + ') ถึงท่าน';
    extMessage = (doc.regNo ? 'ทะเบียนรับ ' + doc.regNo + '\n' : '') + 'เนื้อหาเปิดอ่านได้เฉพาะในระบบสารบรรณ กรุณาเข้าระบบด้วยบัญชีของท่าน';
  }
  userIds.forEach(function (id) {
    if (seen[id]) return;
    seen[id] = 1;
    var u = users.filter(function (x) { return x.id === id; })[0];
    if (!u || !isTrue_(u.active)) return;
    var r = { userId: id, name: u.name, inApp: true, email: '', line: '', telegram: '' };
    appendRow_('Notifications', {
      id: 'N' + Utilities.getUuid().replace(/-/g, '').slice(0, 12), userId: id, docId: docId || '',
      title: title, message: message, createdAt: nowIso_(), readAt: ''
    });
    var text = extTitle + '\n' + extMessage + (link ? '\n' + link : '');
    if (s.emailEnabled === 'true' && u.email) {
      try {
        MailApp.sendEmail({
          to: u.email,
          subject: '[ระบบสารบรรณ' + (s.schoolName ? ' ' + s.schoolName : '') + '] ' + extTitle,
          body: extMessage + (link ? '\n\nเปิดระบบ: ' + link : ''),
          name: 'ระบบสารบรรณ' + (s.schoolName ? ' ' + s.schoolName : '')
        });
        r.email = 'ok';
      } catch (err) { r.email = 'error: ' + err.message; }
    }
    if (s.lineToken && u.lineUserId) {
      r.line = pushLine_(s.lineToken, u.lineUserId, text);
    }
    if (s.telegramToken && u.telegramChatId) {
      r.telegram = sendTelegram_(s.telegramToken, u.telegramChatId, text);
    }
    report.push(r);
  });
  return report;
}

function pushLine_(token, to, text) {
  try {
    var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify({ to: to, messages: [{ type: 'text', text: text.slice(0, 4900) }] })
    });
    return res.getResponseCode() === 200 ? 'ok' : 'error ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 150);
  } catch (err) { return 'error: ' + err.message; }
}

function replyLine_(token, replyToken, text) {
  try {
    UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify({ replyToken: replyToken, messages: [{ type: 'text', text: text }] })
    });
  } catch (err) {}
}

function sendTelegram_(token, chatId, text) {
  try {
    var res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      payload: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 4000), disable_web_page_preview: true })
    });
    return res.getResponseCode() === 200 ? 'ok' : 'error ' + res.getResponseCode();
  } catch (err) { return 'error: ' + err.message; }
}

function handleLineWebhook_(body) {
  var s = getSettings_();
  if (!s.lineToken) return;
  body.events.forEach(function (ev) {
    if (ev.type !== 'message' || !ev.message || ev.message.type !== 'text' || !ev.source || !ev.source.userId) return;
    var m = String(ev.message.text).match(/\b(\d{6})\b/);
    if (!m) {
      replyLine_(s.lineToken, ev.replyToken, 'พิมพ์รหัส 6 หลักจากหน้า "โปรไฟล์ของฉัน" ในระบบสารบรรณ เพื่อรับการแจ้งเตือนทาง LINE');
      return;
    }
    var lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      var row = findRow_('Users', 'bindCode', m[1]);
      if (!row || new Date(row.obj.bindCodeExp) < new Date()) {
        replyLine_(s.lineToken, ev.replyToken, 'รหัสไม่ถูกต้องหรือหมดอายุ กรุณาขอรหัสใหม่ในระบบ');
        return;
      }
      row.obj.lineUserId = ev.source.userId;
      row.obj.bindCode = ''; row.obj.bindCodeExp = '';
      writeRow_('Users', row.index, row.obj);
      replyLine_(s.lineToken, ev.replyToken, 'ผูกบัญชี LINE กับ ' + row.obj.name + ' เรียบร้อยแล้ว');
      log_(row.obj, 'line-bound', '', '');
    } finally { lock.releaseLock(); }
  });
}

function unreadCount_(userId) {
  return readAll_('Notifications').filter(function (n) { return n.userId === userId && !n.readAt; }).length;
}

/* ============================== ผู้ใช้และการยืนยันตัวตน ============================== */

function createUser_(u) {
  var username = normUsername_(u.username);
  if (!/^[a-z0-9._-]{2,30}$/.test(username)) throw new Error("ชื่อผู้ใช้ใช้ได้เฉพาะ a-z 0-9 . _ - ยาว 2–30 ตัว");
  if (findRow_('Users', 'username', username)) throw new Error('ชื่อผู้ใช้นี้มีอยู่แล้ว');
  if (String(u.password).length < 6) throw new Error('รหัสผ่านต้องยาวอย่างน้อย 6 ตัวอักษร');
  var salt = Utilities.getUuid();
  var obj = {
    id: 'U' + Utilities.getUuid().replace(/-/g, '').slice(0, 10), username: username, salt: salt,
    hash: hashPassword_(u.password, salt), name: clean_(u.name), position: clean_(u.position) || ROLES[u.role],
    role: u.role, isAdmin: !!u.isAdmin, email: clean_(u.email), lineUserId: '', telegramChatId: '',
    signature: '', active: u.active === undefined ? true : !!u.active, bindCode: '', bindCodeExp: '',
    createdAt: nowIso_()
  };
  appendRow_('Users', obj);
  return obj;
}

function login_(username, password) {
  var row = findRow_('Users', 'username', normUsername_(username));
  if (!row || !isTrue_(row.obj.active) || hashPassword_(password, row.obj.salt) !== row.obj.hash) {
    Utilities.sleep(600);
    throw new Error('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }
  log_(row.obj, 'login', '', '');
  return { token: makeToken_(row.obj.id), user: publicUser_(row.obj), settings: publicSettings_(), directory: directory_() };
}

function hashPassword_(password, salt) {
  var v = String(salt) + '|' + String(password);
  var bytes = null;
  for (var i = 0; i < 300; i++) {
    bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes ? Utilities.base64Encode(bytes) + v : v,
      Utilities.Charset.UTF_8);
  }
  return Utilities.base64Encode(bytes);
}

function secret_() {
  var props = PropertiesService.getScriptProperties();
  var s = props.getProperty('TOKEN_SECRET');
  if (!s) {
    s = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('TOKEN_SECRET', s);
  }
  return s;
}

function makeToken_(userId) {
  var payload = userId + '.' + (Date.now() + TOKEN_HOURS * 3600000);
  var sig = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, secret_()));
  return Utilities.base64EncodeWebSafe(payload) + '.' + sig;
}

function authUser_(token) {
  if (!token) throw new Error('กรุณาเข้าสู่ระบบ');
  var parts = String(token).split('.');
  if (parts.length !== 2) throw new Error('กรุณาเข้าสู่ระบบใหม่');
  var payload = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString();
  var sig = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, secret_()));
  if (sig !== parts[1]) throw new Error('กรุณาเข้าสู่ระบบใหม่');
  var p = payload.split('.');
  if (Number(p[1]) < Date.now()) throw new Error('หมดเวลาการใช้งาน กรุณาเข้าสู่ระบบใหม่');
  var row = findRow_('Users', 'id', p[0]);
  if (!row || !isTrue_(row.obj.active)) throw new Error('บัญชีนี้ถูกระงับการใช้งาน');
  return row.obj;
}

function requireAdmin_(user) {
  if (!isTrue_(user.isAdmin)) throw new Error('เฉพาะผู้ดูแลระบบ');
}

function publicUser_(u) {
  return {
    id: u.id, username: u.username, name: u.name, position: u.position, role: u.role, roleLabel: ROLES[u.role],
    isAdmin: isTrue_(u.isAdmin), email: u.email, signature: u.signature || '',
    lineBound: !!u.lineUserId, telegramBound: !!u.telegramChatId
  };
}

function adminUser_(u) {
  var p = publicUser_(u);
  delete p.signature;
  p.active = isTrue_(u.active);
  p.hasSignature = !!u.signature;
  return p;
}

function publicSettings_() {
  var s = getSettings_();
  return {
    schoolName: s.schoolName || '', hasDeputy: s.hasDeputy !== 'false', emailEnabled: s.emailEnabled === 'true',
    lineEnabled: !!s.lineToken, telegramEnabled: !!s.telegramToken,
    telegramBotName: s.telegramBotName || '', lineOaId: s.lineOaId || '',
    actingDirectorId: s.actingDirectorId || '', actingDirectorName: actingName_(s.actingDirectorId),
    docCode: s.docCode || '', orderIssuer: s.orderIssuer || '', backendVersion: BACKEND_VERSION,
    ocrServer: true, ocrGemini: s.ocrGemini === 'true' && !!s.geminiKey
  };
}

/* ============================== ทะเบียนหนังสือส่ง / หนังสือเวียน / คำสั่ง ============================== */

function canRegister_(user) {
  return isTrue_(user.isAdmin) || ['clerk', 'deputy', 'director'].indexOf(user.role) !== -1;
}

function outRows_() {
  return readAll_('Outgoing').filter(function (r) { return !isTrue_(r.deleted); }).map(function (r) {
    var o = {};
    SHEETS.Outgoing.forEach(function (k) { o[k] = r[k]; });
    o.seq = Number(r.seq) || 0; o.year = Number(r.year) || 0; o.cancelled = isTrue_(r.cancelled); o.deleted = false;
    if (o.createdAt instanceof Date) o.createdAt = o.createdAt.toISOString();
    if (o.updatedAt instanceof Date) o.updatedAt = o.updatedAt.toISOString();
    return o;
  });
}

/** เลขล่าสุดที่ใช้ไปแล้วก่อนเริ่มใช้ระบบ (กรณีเริ่มใช้ระหว่างปีปฏิทิน) — ระบบออกเลขถัดจากเลขนี้ */
function startNo_(kind, year) {
  return Math.max(0, Math.floor(Number(getSettings_()['startNo_' + kind + '_' + year]) || 0));
}
function startNos_(year) {
  var o = {};
  ['recv', 'send', 'order'].forEach(function (k) { o[k] = startNo_(k, year); });
  return o;
}
function nextNos_(year) {
  var o = startNos_(year);
  readAll_('Docs').forEach(function (d) {
    if (isTrue_(d.deleted)) return;
    var m = String(d.regNo).match(/^(\d+)\/(\d{4})$/);
    if (m && Number(m[2]) === year) o.recv = Math.max(o.recv, Number(m[1]));
  });
  outRows_().forEach(function (r) { if (r.year === year) o[series_(r.kind)] = Math.max(o[series_(r.kind)], r.seq); });
  Object.keys(o).forEach(function (k) { o[k] = o[k] + 1; });
  return o;
}

API.setStartNumbers = function (b, user) {
  if (!isTrue_(user.isAdmin) && user.role !== 'clerk') throw new Error('ตั้งเลขเริ่มต้นได้เฉพาะธุรการหรือผู้ดูแลระบบ');
  var year = Number(b.year) || (new Date().getFullYear() + 543);
  var v = b.values || {};
  var changed = [];
  ['recv', 'send', 'order'].forEach(function (k) {
    if (v[k] === undefined || v[k] === null || v[k] === '') return;
    var n = Number(v[k]);
    if (!isFinite(n) || n < 0 || Math.floor(n) !== n) throw new Error('เลขเริ่มต้นต้องเป็นจำนวนเต็มตั้งแต่ 0 ขึ้นไป');
    if (n !== startNo_(k, year)) { setSetting_('startNo_' + k + '_' + year, String(n)); changed.push(k + '=' + n); }
  });
  if (changed.length) log_(user, 'start-numbers', '', year + ' ' + changed.join(', '));
  return { year: year, start: startNos_(year), next: nextNos_(year) };
};

function formatOutNumber_(kind, seq, year) {
  var code = String(getSettings_().docCode || '').trim();
  if (kind === 'order') return seq + '/' + year;
  if (kind === 'circular') return code ? code + '/ว ' + seq : 'ว ' + seq;
  return code ? code + '/' + seq : String(seq);
}

API.listOutgoing = function (b, user) {
  if (!canRegister_(user)) throw new Error('ทะเบียนหนังสือส่งเปิดได้เฉพาะธุรการและผู้บริหาร');
  var year = Number(b.year) || (new Date().getFullYear() + 543);
  var rows = outRows_().filter(function (r) { return r.year === year && (!b.kind || series_(r.kind) === series_(b.kind)); });
  rows.sort(function (a, c) { return series_(a.kind) === series_(c.kind) ? a.seq - c.seq : series_(a.kind).localeCompare(series_(c.kind)); });
  var years = {};
  outRows_().forEach(function (r) { years[r.year] = 1; });
  years[new Date().getFullYear() + 543] = 1;
  return { year: year, rows: rows, years: Object.keys(years).map(Number).sort(function (a, c) { return c - a; }),
    start: startNos_(year), next: nextNos_(year),
    docCode: getSettings_().docCode || '', orderIssuer: getSettings_().orderIssuer || getSettings_().schoolName || '' };
};

/** ออกเลข: เรียงลำดับต่อเนื่องตลอดปีปฏิทิน แยกชุดหนังสือส่ง / หนังสือเวียน (ว) / คำสั่ง — เลขที่ยกเลิกไม่นำกลับมาใช้ซ้ำ */
API.issueNumber = function (b, user) {
  if (!canRegister_(user)) throw new Error('ออกเลขได้เฉพาะธุรการและผู้บริหาร');
  var kind = String(b.kind || '');
  if (!OUT_KINDS[kind]) throw new Error('ไม่รู้จักชนิดทะเบียน');
  var f = b.fields || {};
  if (!String(f.subject || '').trim()) throw new Error('กรุณากรอกเรื่อง');
  var year = new Date().getFullYear() + 543;
  var max = 0;
  outRows_().forEach(function (r) { if (series_(r.kind) === series_(kind) && r.year === year) max = Math.max(max, r.seq); });
  max = Math.max(max, startNo_(series_(kind), year));
  var seq = max + 1;
  var now = nowIso_();
  var row = {
    id: 'O' + Utilities.getUuid().replace(/-/g, '').slice(0, 12), kind: kind, seq: seq, year: year,
    number: formatOutNumber_(kind, seq, year), date: clean_(f.date) || thaiDate_(new Date()),
    toWhom: clean_(f.toWhom), subject: clean_(f.subject), owner: clean_(f.owner) || user.name, note: clean_(f.note, 1000),
    refDocId: clean_(f.refDocId), createdBy: user.id, createdByName: user.name, createdAt: now, updatedAt: now,
    cancelled: false, cancelReason: ''
  };
  appendRow_('Outgoing', row);
  log_(user, 'issue-' + kind, row.refDocId, row.number + ' ' + row.subject);
  if (row.refDocId) {
    try {
      var d = getDoc_(row.refDocId);
      addHistory_(d, user, 'ออกเลข' + OUT_KINDS[kind].replace('ทะเบียน', '') + ' ที่ ' + row.number + ' — ' + row.subject);
      saveDocKeepRev_(d);
    } catch (e) {}
  }
  return row;
};

function outRowFor_(id, user) {
  var found = findRow_('Outgoing', 'id', String(id || ''));
  if (!found) throw new Error('ไม่พบรายการในทะเบียน');
  var o = outRows_().filter(function (r) { return r.id === found.obj.id; })[0];
  if (!isTrue_(user.isAdmin) && user.role !== 'clerk' && o.createdBy !== user.id) throw new Error('แก้ไขได้เฉพาะผู้ออกเลข ธุรการ หรือผู้ดูแลระบบ');
  return { index: found.index, row: o };
}

API.updateOutgoing = function (b, user) {
  if (!canRegister_(user)) throw new Error('ไม่มีสิทธิ์');
  var x = outRowFor_(b.id, user);
  var f = b.fields || {};
  ['date', 'toWhom', 'subject', 'owner'].forEach(function (k) { if (f[k] !== undefined) x.row[k] = clean_(f[k]); });
  if (f.note !== undefined) x.row.note = clean_(f.note, 1000);
  if (!String(x.row.subject || '').trim()) throw new Error('กรุณากรอกเรื่อง');
  if (f.circular !== undefined && x.row.kind !== 'order') x.row.kind = f.circular ? 'circular' : 'send';
  if (f.seq !== undefined && f.seq !== '' && Number(f.seq) !== x.row.seq) {
    var n = Number(f.seq);
    if (!isFinite(n) || n < 1 || Math.floor(n) !== n) throw new Error('เลขที่ต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป');
    var dup = outRows_().some(function (r) { return r.id !== x.row.id && r.year === x.row.year && series_(r.kind) === series_(x.row.kind) && r.seq === n; });
    if (dup) throw new Error('เลขที่ ' + n + ' มีอยู่แล้วในทะเบียนปีนี้');
    x.row.seq = n;
  }
  x.row.number = formatOutNumber_(x.row.kind, x.row.seq, x.row.year);
  x.row.updatedAt = nowIso_();
  writeRow_('Outgoing', x.index, x.row);
  log_(user, 'update-outgoing', x.row.refDocId, x.row.number);
  return x.row;
};

/** ลบรายการออกจากทะเบียน (เช่น ลงผิด) — ต่างจาก "ยกเลิกเลข" ที่คงรายการไว้ */
API.deleteOutgoing = function (b, user) {
  if (!canRegister_(user)) throw new Error('ไม่มีสิทธิ์');
  var x = outRowFor_(b.id, user);
  var reason = clean_(b.reason, 500);
  if (!reason) throw new Error('กรุณาระบุเหตุผลที่ลบรายการ');
  var raw = findRow_('Outgoing', 'id', x.row.id).obj;
  raw.deleted = true; raw.deleteReason = reason; raw.updatedAt = nowIso_();
  delete raw._row;
  writeRow_('Outgoing', x.index, raw);
  log_(user, 'delete-outgoing', x.row.refDocId, x.row.number + ' ' + x.row.subject + ' — ' + reason);
  return true;
};

/** แก้ไขรายการในทะเบียนหนังสือรับ (เลขทะเบียนรับ ที่ ลงวันที่ จาก ถึง เรื่อง) — ธุรการหรือผู้ดูแลระบบ */
API.updateRecv = function (b, user) {
  if (!isTrue_(user.isAdmin) && user.role !== 'clerk') throw new Error('แก้ไขทะเบียนหนังสือรับได้เฉพาะธุรการหรือผู้ดูแลระบบ');
  var d = getDoc_(b.id);
  var f = b.fields || {};
  var changes = [];
  var oldReg = d.regNo;
  if (f.regSeq !== undefined && f.regSeq !== '') {
    var m = String(d.regNo || '').match(/^(\d+)\/(\d{4})$/);
    if (!m) throw new Error('หนังสือฉบับนี้ยังไม่มีเลขทะเบียนรับ');
    var n = Number(f.regSeq);
    if (!isFinite(n) || n < 1 || Math.floor(n) !== n) throw new Error('เลขทะเบียนรับต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป');
    var reg = n + '/' + m[2];
    if (reg !== d.regNo) {
      var dup = readAll_('Docs').some(function (r) { return !isTrue_(r.deleted) && r.id !== d.id && String(r.regNo) === reg; });
      if (dup) throw new Error('เลขทะเบียนรับ ' + reg + ' มีอยู่แล้ว');
      d.regNo = reg; changes.push('เลขทะเบียนรับ ' + oldReg + ' → ' + reg);
    }
  }
  var map = { docNo: 'docNo', docDate: 'docDate', fromAgency: 'sender', toWhom: 'toWhom', subject: 'subject' };
  Object.keys(map).forEach(function (k) {
    if (f[k] === undefined) return;
    var v = clean_(f[k]);
    if (k === 'subject' && !v) throw new Error('กรุณากรอกเรื่อง');
    if (v !== String(d[k] || '')) { d[k] = v; changes.push(k); }
  });
  if (!changes.length) return docSummary_(d, user);
  // ปรับข้อมูลหนังสือฉบับเต็มให้ตรงกัน
  var patch = function (o) {
    Object.keys(map).forEach(function (k) { if (f[k] !== undefined) o[map[k]] = d[k]; });
    if (d.regNo !== oldReg && o.routingFlow) o.routingFlow.archiveRegNo = d.regNo;
    return o;
  };
  if (d.payloadFileId) {
    try {
      var txt = DriveApp.getFileById(d.payloadFileId).getBlob().getDataAsString('UTF-8');
      d.payloadFileId = savePayload_(d.id, JSON.stringify(patch(JSON.parse(txt))), d.payloadFileId);
    } catch (e) {}
  }
  if (d.lite) { try { d.lite = JSON.stringify(patch(JSON.parse(d.lite))); } catch (e) {} }
  addHistory_(d, user, 'แก้ไขทะเบียนหนังสือรับ: ' + changes.join(', '));
  saveDoc_(d);
  log_(user, 'update-recv', d.id, changes.join(', '));
  return docSummary_(d, user);
};

API.cancelOutgoing = function (b, user) {
  if (!canRegister_(user)) throw new Error('ไม่มีสิทธิ์');
  var x = outRowFor_(b.id, user);
  var reason = clean_(b.reason, 500);
  if (!reason) throw new Error('กรุณาระบุเหตุผลที่ยกเลิกเลข');
  x.row.cancelled = true; x.row.cancelReason = reason; x.row.updatedAt = nowIso_();
  writeRow_('Outgoing', x.index, x.row);
  log_(user, 'cancel-outgoing', x.row.refDocId, x.row.number + ' ' + reason);
  return x.row;
};

function actingName_(id) {
  if (!id) return '';
  var u = readAll_('Users').filter(function (x) { return x.id === id; })[0];
  return u ? u.name : '';
}

/** ตั้ง/ยกเลิก รองผู้อำนวยการรักษาการในตำแหน่งผู้อำนวยการ — ผู้ดูแลระบบหรือผู้อำนวยการ */
API.setActingDirector = function (b, user) {
  if (!isTrue_(user.isAdmin) && user.role !== 'director') throw new Error('ตั้งผู้รักษาการได้เฉพาะผู้อำนวยการหรือผู้ดูแลระบบ');
  var id = String(b.userId || '');
  if (id) {
    var u = readAll_('Users').filter(function (x) { return x.id === id; })[0];
    if (!u || u.role !== 'deputy' || !isTrue_(u.active)) throw new Error('ผู้รักษาการในตำแหน่งผู้อำนวยการต้องเป็นบัญชีรองผู้อำนวยการที่ใช้งานอยู่');
  }
  var prev = getSettings_().actingDirectorId || '';
  setSetting_('actingDirectorId', id);
  log_(user, 'acting-director', '', id ? 'ตั้ง ' + actingName_(id) : 'ยกเลิก ' + actingName_(prev));
  if (id && id !== prev) notifyUsers_([id], 'ท่านได้รับมอบให้รักษาการในตำแหน่งผู้อำนวยการ', 'ท่านเกษียนสั่งการหนังสือในขั้นตอนของผู้อำนวยการได้จนกว่าจะยกเลิกการรักษาการ\nตั้งค่าโดย ' + user.name, '');
  if (prev && prev !== id) notifyUsers_([prev], 'สิ้นสุดการรักษาการในตำแหน่งผู้อำนวยการ', 'ยกเลิกโดย ' + user.name, '');
  return publicSettings_();
};

function usersByRole_(role) {
  return readAll_('Users').filter(function (u) { return u.role === role && isTrue_(u.active); });
}

/* ============================== หนังสือ ============================== */

var JSON_DOC_FIELDS = ['endorse1', 'endorse2', 'endorse3', 'layout', 'assignees', 'history', 'attachments'];

function parseDoc_(row) {
  var d = {};
  Object.keys(row).forEach(function (k) { d[k] = row[k]; });
  JSON_DOC_FIELDS.forEach(function (k) {
    var v = d[k];
    if (typeof v === 'string' && v) {
      try { d[k] = JSON.parse(v); } catch (e) { d[k] = null; }
    } else if (!v) {
      d[k] = (k === 'assignees' || k === 'history' || k === 'attachments') ? [] : (k === 'layout' ? {} : null);
    }
  });
  ['receivedAt', 'updatedAt'].forEach(function (k) {
    if (d[k] instanceof Date) d[k] = d[k].toISOString();
  });
  return d;
}

function serializeDoc_(d) {
  var o = {};
  SHEETS.Docs.forEach(function (k) {
    var v = d[k];
    o[k] = JSON_DOC_FIELDS.indexOf(k) !== -1 ? (v ? JSON.stringify(v) : '') : (v === undefined || v === null ? '' : v);
  });
  return o;
}

function getDoc_(id) {
  var row = findRow_('Docs', 'id', String(id || ''));
  if (!row || isTrue_(row.obj.deleted)) throw new Error('ไม่พบหนังสือ');
  return parseDoc_(row.obj);
}

function insertDoc_(d) {
  appendRow_('Docs', serializeDoc_(d));
}

function saveDoc_(d) {
  d.updatedAt = nowIso_();
  d.rev = (Number(d.rev) || 0) + 1;
  var row = findRow_('Docs', 'id', d.id);
  if (!row) throw new Error('ไม่พบหนังสือ');
  writeRow_('Docs', row.index, serializeDoc_(d));
}

function addHistory_(d, user, text) {
  d.history = d.history || [];
  d.history.push({ at: nowIso_(), userId: user.id, name: user.name, role: user.role, text: text });
}

function nextRegNo_() {
  var year = new Date().getFullYear() + 543;
  var max = 0;
  readAll_('Docs').forEach(function (d) {
    if (isTrue_(d.deleted)) return;
    var m = String(d.regNo).match(/^(\d+)\/(\d{4})$/);
    if (m && Number(m[2]) === year) max = Math.max(max, Number(m[1]));
  });
  max = Math.max(max, startNo_('recv', year));
  return (max + 1) + '/' + year;
}

function saveFile_(file, regNo) {
  var mime = String(file.mime || 'application/octet-stream');
  if (!/^(application\/pdf|image\/(png|jpeg|jpg|webp))$/.test(mime)) throw new Error('รองรับเฉพาะไฟล์ PDF, JPG, PNG');
  var bytes = Utilities.base64Decode(String(file.base64));
  if (bytes.length > 25 * 1024 * 1024) throw new Error('ไฟล์ใหญ่เกิน 25 MB');
  var name = String(regNo).replace('/', '-') + '_' + String(file.name || 'document').replace(/[\\\/:*?"<>|]/g, '_').slice(0, 120);
  var f = driveFolder_().createFile(Utilities.newBlob(bytes, mime, name));
  return { id: f.getId(), name: name, mime: mime };
}

function driveFolder_() {
  var s = getSettings_();
  if (s.driveFolderId) {
    try { return DriveApp.getFolderById(s.driveFolderId); } catch (e) {}
  }
  var folder = DriveApp.createFolder('Saraban Files' + (s.schoolName ? ' - ' + s.schoolName : ''));
  setSetting_('driveFolderId', folder.getId());
  return folder;
}

/* ============================== ชีต ============================== */

var _cache = {};

function ss_() {
  return SpreadsheetApp.getActiveSpreadsheet();
}

function sheet_(name) {
  var sh = ss_().getSheetByName(name);
  if (!sh) {
    sh = ss_().insertSheet(name);
    sh.getRange(1, 1, 1, SHEETS[name].length).setValues([SHEETS[name]]);
    sh.setFrozenRows(1);
  } else {
    var head = sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0];
    var missing = SHEETS[name].filter(function (h) { return head.indexOf(h) === -1; });
    if (missing.length) {
      var start = head.filter(String).length;
      sh.getRange(1, start + 1, 1, missing.length).setValues([missing]);
    }
  }
  return sh;
}

function headers_(name) {
  var sh = sheet_(name);
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
}

function readAll_(name) {
  if (_cache[name]) return _cache[name];
  var sh = sheet_(name);
  var vals = sh.getDataRange().getValues();
  var head = vals[0];
  var out = [];
  for (var r = 1; r < vals.length; r++) {
    if (vals[r].join('') === '') continue;
    var o = { _row: r + 1 };
    head.forEach(function (h, i) { if (h) o[h] = fixCell_(h, vals[r][i]); });
    out.push(o);
  }
  _cache[name] = out;
  return out;
}

function findRow_(name, key, value) {
  var all = readAll_(name);
  for (var i = 0; i < all.length; i++) {
    if (String(all[i][key]) === String(value)) return { index: all[i]._row, obj: all[i] };
  }
  return null;
}

function toRow_(name, obj) {
  return headers_(name).map(function (h) {
    var v = obj[h];
    if (v === undefined || v === null) return '';
    if (typeof v === 'boolean') return v;
    // บังคับเป็นข้อความ: กันชีตแปลง "1/2569" เป็นวันที่ หรือ "0812..." เป็นตัวเลข
    if (typeof v === 'string' && /^[0-9+\-=]/.test(v)) return "'" + v;
    return v;
  });
}

/** แปลงค่าที่ชีตเคยแปลงอัตโนมัติกลับเป็นข้อความ (เช่น เลขทะเบียนรับ 1/2569 ที่กลายเป็นวันที่) */
function fixCell_(header, v) {
  if (header === 'regNo' && v instanceof Date) {
    return Utilities.formatDate(v, ss_().getSpreadsheetTimeZone(), 'M/yyyy');
  }
  if ((header === 'telegramChatId' || header === 'bindCode') && typeof v === 'number') return String(v);
  return v;
}

function appendRow_(name, obj) {
  sheet_(name).appendRow(toRow_(name, obj));
  delete _cache[name];
}

function writeRow_(name, rowIndex, obj) {
  var row = toRow_(name, obj);
  sheet_(name).getRange(rowIndex, 1, 1, row.length).setValues([row]);
  delete _cache[name];
}

function getSettings_() {
  var out = {};
  readAll_('Settings').forEach(function (r) { if (r.key) out[r.key] = String(r.value); });
  return out;
}

function setSetting_(key, value) {
  var row = findRow_('Settings', 'key', key);
  if (row) writeRow_('Settings', row.index, { key: key, value: value });
  else appendRow_('Settings', { key: key, value: value });
}

function log_(user, action, docId, detail) {
  try {
    appendRow_('Log', {
      time: nowIso_(), userId: user ? user.id : '', userName: user ? user.name : '',
      action: action, docId: docId || '', detail: String(detail || '').slice(0, 500)
    });
  } catch (e) {}
}

/* ============================== ตัวช่วย ============================== */

function nowIso_() { return new Date().toISOString(); }
function isTrue_(v) { return v === true || v === 'TRUE' || v === 'true' || v === 1; }
function normUsername_(u) { return String(u || '').trim().toLowerCase(); }
function clamp_(v) { v = Number(v); return isNaN(v) ? 0 : Math.max(0, Math.min(0.98, v)); }
function clean_(v, max) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max || 500);
}
function requireFields_(o, keys) {
  keys.forEach(function (k) { if (!String(o[k] || '').trim()) throw new Error('ข้อมูลไม่ครบ: ' + k); });
}
function thaiDate_(d) {
  var m = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม',
    'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
  return d.getDate() + ' ' + m[d.getMonth()] + ' ' + (d.getFullYear() + 543);
}

/** รันครั้งเดียวจากตัวแก้ไขสคริปต์ เพื่อสร้างชีตและขอสิทธิ์ Drive / Mail / UrlFetch */
function setupSheets() {
  Object.keys(SHEETS).forEach(sheet_);
  driveFolder_();
  secret_();
  Logger.log('สร้างชีตและโฟลเดอร์เรียบร้อย');
}
