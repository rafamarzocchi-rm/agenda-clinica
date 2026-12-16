'use strict';
const APP_VERSION = '1.7.1'; // manter igual ao version.json
/* ===== Dados (localStorage) — cifrados com o PIN quando há PIN ===== */
const KEY = 'agendaClinica.v1', ENC_KEY = 'agendaClinica.enc';
const LOCK_KEY = 'agendaClinica.lock', LOCK_SKIP = 'agendaClinica.lockSkip', LOCK_FAIL = 'agendaClinica.lockFail';
const lockCfg = () => { try { return JSON.parse(localStorage.getItem(LOCK_KEY)); } catch { return null; } };
const KDF_ITER = 600000;
const b64 = u => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const newSalt = () => b64(crypto.getRandomValues(new Uint8Array(16)));
let DK = null, DR = null; // chave de dados (CryptoKey) e seus bytes: existem só na memória, enquanto o app está destravado
async function deriveKey(secret, salt, iter) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: unb64(salt), iterations: iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encText(key, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv: b64(iv), ct: b64(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)))) };
}
async function decText(key, o) { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(o.iv) }, key, unb64(o.ct))); }
// A chave dos dados é aleatória e fica guardada "embrulhada" de duas formas: pelo PIN e pelo código de recuperação.
const dekKey = raw => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
async function wrapDek(secret, raw) {
  const salt = newSalt(), k = await deriveKey(secret, salt, KDF_ITER), iv = crypto.getRandomValues(new Uint8Array(12));
  return { salt, iter: KDF_ITER, iv: b64(iv), ct: b64(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, raw))) };
}
async function unwrapDek(secret, w) { return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(w.iv) }, await deriveKey(secret, w.salt, w.iter), unb64(w.ct))); }
const okWrap = w => !!w && typeof w.salt === 'string' && typeof w.iv === 'string' && typeof w.ct === 'string' && Number.isInteger(w.iter) && w.iter >= 100000 && w.iter <= 2000000;
const REC_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem I, O, 0, 1 (confundem)
const newRecCode = () => [...crypto.getRandomValues(new Uint8Array(20))].map(x => REC_ABC[x & 31]).join('');
const fmtRec = c => c.match(/.{4}/g).join('-');
const normRec = t => [...String(t || '').toUpperCase()].filter(ch => REC_ABC.includes(ch)).join('');
const DEF = {
  settings: {
    clinica: 'Minha Clínica', slot: 30, inicio: '08:00', fim: '18:00',
    msgConfirma: 'Olá, {nome}! Aqui é da {clinica}. Passando para confirmar seu atendimento de {tipo} {dia}, {data}, às {hora}. Pode confirmar sua presença? Responda SIM para confirmar ou avise se precisar remarcar. 😊',
    msgPos: 'Olá, {nome}! Aqui é da {clinica}. Já faz {dias} dias desde seu atendimento de {tipo}, em {data}. Como você está se sentindo? Os sintomas ainda persistem ou já sumiram? Se precisar, é só responder por aqui. 😊',
    msgSem: 'Olá, {nome}! Aqui é da {clinica}. Faz {dias} dias desde seu último atendimento, em {data}. Como você está? Está precisando de uma consulta ou de um retorno? Se quiser, verifico um horário para você. 😊',
    msgAniv: 'Olá, {nome}! Aqui é da {clinica}. Hoje é um dia especial: feliz aniversário! Desejamos muita saúde e felicidade para você.',
    msgEspera: 'Olá, {nome}! Aqui é da {clinica}. Abriu um horário {dia}, {data}, às {hora}. Você ainda tem interesse em ser atendido? Responda por aqui para confirmarmos.',
    backupDias: 7, lastBackup: ''
  },
  patients: [], types: [
    { id: 't1', nome: 'Consulta', duracao: 30, preco: 200, retornoDias: 30, posDias: [3, 10], semDias: 30 },
    { id: 't2', nome: 'Retorno', duracao: 20, preco: 0, retornoDias: 0 },
    { id: 't3', nome: 'Revisão', duracao: 20, preco: 100, retornoDias: 0 }
  ], appts: [], cash: [], convenios: [], blocks: [], wait: [], packs: []
};
const OLD_CONF = "Olá, {nome}! Aqui é da {clinica}. Passando para confirmar sua consulta ({tipo}) {dia}, {data}, às {hora}. Pode confirmar sua presença? Responda SIM para confirmar ou avise se precisar remarcar. 😊";
const normalize = d => { const o = { ...structuredClone(DEF), ...d, settings: { ...DEF.settings, ...d.settings } }; if (o.settings.msgConfirma === OLD_CONF) o.settings.msgConfirma = DEF.settings.msgConfirma; return o; };
let S = load(); // normalize precisa existir antes desta linha (senão a leitura falha e o app abre vazio)
function load() {
  if (lockCfg()?.enc) return structuredClone(DEF); // cifrado: só abre depois do PIN
  try { const d = JSON.parse(localStorage.getItem(KEY)); if (d) return normalize(d); } catch (e) {}
  return structuredClone(DEF);
}
// Gravações cifradas são assíncronas e ficam numa fila, para manter a ordem
let saveChain = Promise.resolve();
const enqueue = fn => (saveChain = saveChain.catch(() => {}).then(fn));
function save() {
  if (lockCfg()?.enc) {
    if (!DK) return; // bloqueado: nunca grava (evita sobrescrever os dados com a tela vazia)
    const key = DK, txt = JSON.stringify(S);
    enqueue(async () => localStorage.setItem(ENC_KEY, JSON.stringify(await encText(key, txt)))).catch(() => toast('Não foi possível salvar. Faça um backup.'));
  } else localStorage.setItem(KEY, JSON.stringify(S));
}

/* ===== Utilidades ===== */
const $ = (s, r = document) => r.querySelector(s);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const brl = n => (+n || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const today = () => ymd(new Date());
const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return ymd(d); };
const fmtD = s => s ? s.split('-').reverse().join('/') : '';
const DIAS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
const dow = s => DIAS[parse(s).getDay()];
const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const patient = id => S.patients.find(p => p.id === id);
const type = id => S.types.find(t => t.id === id);
const conv = nome => S.convenios.find(c => c.nome.toLowerCase() === String(nome || '').trim().toLowerCase());
const isConv = pid => { const n = (patient(pid)?.convenio || '').trim().toLowerCase(); return !!n && n !== 'particular'; };
const priceFor = (pid, tid) => { const v = conv(patient(pid)?.convenio)?.precos?.[tid]; return v != null && v !== '' && Number.isFinite(+v) ? +v : (type(tid)?.preco || 0); };
const STATUS = { agendada: 'Agendada', confirmada: 'Confirmada', atendida: 'Atendida', faltou: 'Faltou', cancelada: 'Cancelada' };
const KIND = { consulta: 'Consulta', retorno: 'Retorno', revisao: 'Revisão' };
const METHODS = ['Dinheiro', 'Pix', 'Cartão débito', 'Cartão crédito', 'Convênio', 'Outro'];

function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2400); }

function waLink(phone, text) {
  let n = String(phone || '').replace(/\D/g, '');
  if (!n) return null;
  if (n.length <= 11) n = '55' + n;
  // O WhatsApp (celular e Web) corrompe emojis que chegam por link; por isso eles são removidos do texto enviado.
  const limpo = String(text || '').replace(/[\p{Extended_Pictographic}\u200D\uFE0F]/gu, '').replace(/[ \t]+(?=\n|$)/g, '').replace(/ {2,}/g, ' ').trim();
  return `https://wa.me/${n}?text=${encodeURIComponent(limpo)}`;
}
function fillMsg(tpl, a, dias = '') {
  const p = patient(a.patientId), t = type(a.typeId);
  return tpl.replace(/\{nome\}/g, (p?.nome || '').split(' ')[0]).replace(/\{clinica\}/g, S.settings.clinica)
    .replace(/\{tipo\}/g, t?.nome || KIND[a.kind]).replace(/\{data\}/g, fmtD(a.date)).replace(/\{dia\}/g, dow(a.date)).replace(/\{hora\}/g, a.time).replace(/\{dias\}/g, dias);
}

/* ===== Modal ===== */
const dlg = $('#modal');
let modalId = 0;
function modal(title, body, onSave, saveLabel = 'Salvar', extraFooter = '') {
  dlg.innerHTML = `<form method="dialog" id="mf"><h2>${title}</h2>${body}
    <div class="row sp" style="margin-top:14px"><button type="button" class="b o" data-close>Fechar</button>
    <span class="row">${extraFooter}${onSave ? `<button class="b">${saveLabel}</button>` : ''}</span></div></form>`;
  if (!dlg.open) dlg.showModal();
  const token = ++modalId, f = $('#mf');
  f.onsubmit = e => {
    e.preventDefault();
    if (!onSave) return;
    if (onSave(Object.fromEntries(new FormData(f)), f) !== false) { if (token === modalId) dlg.close(); render(); }
  };
}
dlg.addEventListener('click', e => { if (e.target.matches('[data-close]')) { dlg.close(); render(); } });

/* ===== Navegação ===== */
let view = 'agenda', day = today(), confDay = addDays(today(), 1), confTab = 'conf', cashFrom = today(), cashTo = today(), q = '';
const TITLES = { agenda: 'Agenda', confirmar: 'Mensagens', pacientes: 'Pacientes', caixa: 'Caixa', config: 'Ajustes' };
$('#nav').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { view = b.dataset.view; render(); scrollTo(0, 0); } });

function render() {
  $('#title').textContent = TITLES[view];
  $('#clinicName').textContent = S.settings.clinica;
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('on', b.dataset.view === view));
  $('#app').innerHTML = { agenda: vAgenda, confirmar: vMensagens, pacientes: vPacientes, caixa: vCaixa, config: vConfig }[view]();
  if (view === 'pacientes') { const i = $('#q'); if (i && q) { i.focus(); i.setSelectionRange(q.length, q.length); } }
}

/* ===== Agenda ===== */
const dayAppts = d => S.appts.filter(a => a.date === d).sort((a, b) => a.time.localeCompare(b.time));
function vAgenda() {
  const list = dayAppts(day), ativos = list.filter(a => a.status !== 'cancelada');
  return `${alertsHtml()}<div class="nav-d"><button class="b o s" data-act="dayGo" data-n="-1">‹</button>
    <input type="date" value="${day}" data-act="dayPick"><button class="b o s" data-act="dayGo" data-n="1">›</button>
    <button class="b s" data-act="dayGo" data-n="0">Hoje</button></div>
    <p class="mut" style="margin-bottom:8px">${dow(day)} · ${ativos.length} consulta(s)</p>
    ${blocksOn(day).map(b => `<div class="card blk">🚫 ${b.t1 ? b.t1 + '–' + b.t2 : 'Dia todo'}${b.note ? ' · ' + esc(b.note) : ''}</div>`).join('')}
    ${list.length ? list.map(apptCard).join('') : '<div class="empty">Nenhuma consulta neste dia.<br>Toque no + para agendar.</div>'}
    <button class="fab" data-act="newAppt" title="Nova consulta">+</button>`;
}
function apptCard(a) {
  const p = patient(a.patientId), t = type(a.typeId), open = !['atendida', 'faltou', 'cancelada'].includes(a.status);
  return `<div class="card appt ${a.status}"><div class="row">
    <div class="time">${a.time}</div>
    <div class="grow"><div class="big">${esc(p?.nome || 'Paciente removido')}</div>
      <div class="mut">${esc(t?.nome || '')} · ${KIND[a.kind]}${a.paid ? ' · 💵 pago' : ''}${a.packId ? ' · 📦 pacote' : ''}${a.notes ? ' · ' + esc(a.notes) : ''}</div></div>
    <span class="badge ${a.status}">${STATUS[a.status]}</span></div>
    <div class="row" style="margin-top:8px">
    ${open ? `<button class="b s g" data-act="finish" data-id="${a.id}">✔ Atender</button>
      <button class="b s o" data-act="wa" data-id="${a.id}">💬 WhatsApp</button>
      ${a.status === 'agendada' ? `<button class="b s o" data-act="setSt" data-id="${a.id}" data-st="confirmada">Confirmou</button>` : ''}` : ''}
    <button class="b s o" data-act="editAppt" data-id="${a.id}">Editar</button>
    ${open ? `<button class="b s r" data-act="setSt" data-id="${a.id}" data-st="faltou">Faltou</button>` : ''}
    ${a.status === 'atendida' && !a.paid && a.price > 0 ? `<button class="b s" data-act="receive" data-id="${a.id}">Receber ${brl(a.price)}</button>` : ''}
    </div></div>`;
}

function conflict(date, time, typeId, ignoreId) {
  const s = toMin(time), e = s + (type(typeId)?.duracao || S.settings.slot);
  return S.appts.find(a => a.id !== ignoreId && a.date === date && !['cancelada', 'faltou'].includes(a.status) &&
    toMin(a.time) < e && s < toMin(a.time) + (type(a.typeId)?.duracao || S.settings.slot));
}
function typeOpts(sel) { return S.types.map(t => `<option value="${t.id}" ${t.id === sel ? 'selected' : ''}>${esc(t.nome)} — ${brl(t.preco)}</option>`).join(''); }
function patOpts(sel) { return [...S.patients].sort((a, b) => a.nome.localeCompare(b.nome)).map(p => `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${esc(p.nome)}</option>`).join(''); }

function apptForm(a = {}) {
  return `<label>Paciente</label><div class="row"><select name="patientId" required class="grow"><option value="">Selecione…</option>${patOpts(a.patientId)}</select>
    <button type="button" class="b s o" data-act="quickPatient">+ Novo</button></div>
    <div class="grid2"><div><label>Data</label><input type="date" name="date" required value="${a.date || day}"></div>
    <div><label>Hora</label><input type="time" name="time" required step="300" value="${a.time || S.settings.inicio}"></div></div>
    <div class="grid2"><div><label>Tipo de consulta</label><select name="typeId">${typeOpts(a.typeId)}</select></div>
    <div><label>Categoria</label><select name="kind">${Object.entries(KIND).map(([k, v]) => `<option value="${k}" ${a.kind === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div></div>
    <label>Observação</label><input name="notes" value="${esc(a.notes || '')}" placeholder="Ex.: primeira vez, trazer exames">`;
}
function saveAppt(d, id) {
  if (!d.patientId) { toast('Selecione o paciente'); return false; }
  const c = conflict(d.date, d.time, d.typeId, id);
  if (c && !confirm(`Já existe consulta às ${c.time} (${patient(c.patientId)?.nome}). Agendar mesmo assim?`)) return false;
  const bk = blockConflict(d.date, d.time, d.typeId);
  if (bk && !confirm(`Horário bloqueado${bk.note ? ' (' + bk.note + ')' : ''}. Agendar mesmo assim?`)) return false;
  const price = priceFor(d.patientId, d.typeId);
  if (id) Object.assign(S.appts.find(a => a.id === id), { ...d });
  else S.appts.push({ id: uid(), status: 'agendada', price, paid: false, ...d });
  if (id) { const a = S.appts.find(x => x.id === id); if (!a.paid && a.status !== 'atendida') a.price = price; }
  if (!id) S.wait = S.wait.filter(w => w.patientId !== d.patientId);
  save(); day = d.date; toast('Consulta salva');
}
function newAppt(pre = {}) {
  if (!S.patients.length) { toast('Cadastre um paciente primeiro'); return editPatient(); }
  modal('Nova consulta', apptForm(pre), d => saveAppt(d));
}

/* ===== Atendimento / finalizar ===== */
function finish(id) {
  const a = S.appts.find(x => x.id === id), t = type(a.typeId), p = patient(a.patientId);
  const ret = t?.retornoDias ? addDays(a.date, t.retornoDias) : '';
  const cv = isConv(a.patientId), pk = S.packs.find(k => k.patientId === a.patientId && k.used < k.total);
  modal(`Atender: ${esc(p?.nome)}`, `
    <div class="grid2"><div><label>Valor (R$)</label><input type="number" step="0.01" min="0" name="price" value="${priceFor(a.patientId, a.typeId)}"></div>
    <div><label>Forma de pagamento</label><select name="method">${METHODS.map(m => `<option ${cv && m === 'Convênio' ? 'selected' : ''}>${m}</option>`).join('')}</select></div></div>
    ${pk ? `<label class="ck"><input type="checkbox" name="usePack" checked> Descontar do pacote ${esc(pk.nome)} (restam ${pk.total - pk.used})</label>` : ''}
    <label class="ck"><input type="checkbox" name="pay" ${cv ? '' : 'checked'}> Receber agora (lança no caixa)</label>
    ${cv ? '<p class="mut">Paciente de convênio: se não receber agora, fica em “A receber” no Caixa até o convênio pagar.</p>' : ''}
    <hr><h2>Prontuário</h2>${noteFields}
    <label>Anotação do atendimento</label><textarea name="note"></textarea>
    <hr><h2>Próximos agendamentos</h2>
    <div class="grid2"><div><label>Retorno em</label><input type="date" name="retDate" value="${ret}"></div>
    <div><label>Hora</label><input type="time" name="retTime" value="${a.time}"></div></div>
    <div class="grid2"><div><label>Revisão em</label><input type="date" name="revDate"></div>
    <div><label>Hora</label><input type="time" name="revTime" value="${a.time}"></div></div>
    <p class="mut">Deixe a data em branco para não agendar.</p>`, d => {
    a.status = 'atendida'; a.price = +d.price || 0;
    const usePack = !!(d.usePack && pk);
    if (usePack) { pk.used++; a.packId = pk.id; a.price = 0; a.paid = true; }
    else if (d.pay && a.price > 0) addCash({ date: today(), desc: `${t?.nome || 'Consulta'} — ${p?.nome}`, amount: a.price, kind: 'in', method: d.method, apptId: a.id }), a.paid = true;
    const nt = mkNote(d, a.date); if (nt) (p.history ||= []).unshift(nt);
    const mk = (date, time, kind, tName) => {
      if (!date) return;
      const ty = S.types.find(x => x.nome.toLowerCase() === tName) || t;
      if (conflict(date, time, ty.id) && !confirm(`Horário ${fmtD(date)} ${time} já ocupado. Agendar mesmo assim?`)) return;
      S.appts.push({ id: uid(), patientId: a.patientId, typeId: ty.id, date, time, kind, status: 'agendada', price: priceFor(a.patientId, ty.id), paid: false, notes: '' });
    };
    mk(d.retDate, d.retTime, 'retorno', 'retorno'); mk(d.revDate, d.revTime, 'revisao', 'revisão');
    save(); toast(usePack ? `Atendimento finalizado. Restam ${pk.total - pk.used} sessão(ões) no pacote.` : 'Atendimento finalizado');
  }, 'Finalizar');
}
function addCash(c) { S.cash.push({ id: uid(), ...c }); save(); }

/* ===== Mensagens: confirmação, pós-consulta e paciente sem consulta ===== */
const POS_OPTS = [3, 5, 10], SEM_OPTS = [15, 30, 45, 60];
const daysBetween = (a, b) => Math.round((parse(b) - parse(a)) / 864e5);
// Pós-consulta: consulta atendida + dia configurado no tipo; aparece no dia e fica 7 dias até enviar ou dispensar
function posList() {
  const t0 = today(), out = [];
  S.appts.forEach(a => { if (a.status !== 'atendida') return;
    (type(a.typeId)?.posDias || []).forEach(d => { const due = addDays(a.date, d);
      if (due <= t0 && due >= addDays(t0, -7) && !a.posSent?.[d]) out.push({ a, d, due }); }); });
  return out.sort((x, y) => x.due.localeCompare(y.due));
}
// Sem consulta: última consulta atendida há X dias (X do tipo dela) e nada agendado pela frente
function semList() {
  const t0 = today(), out = [];
  S.patients.forEach(p => { const ap = S.appts.filter(a => a.patientId === p.id);
    if (ap.some(a => ['agendada', 'confirmada'].includes(a.status) && a.date >= t0)) return;
    const last = ap.filter(a => a.status === 'atendida' && a.date <= t0).sort((x, y) => y.date.localeCompare(x.date))[0];
    const lim = last && type(last.typeId)?.semDias || 0; if (!lim) return;
    const dias = daysBetween(last.date, t0);
    if (dias >= lim && p.semSent !== last.date) out.push({ p, a: last, dias }); });
  return out.sort((x, y) => y.dias - x.dias);
}
function vMensagens() {
  const np = posList().length, ns = semList().length, na = anivList().length;
  const tab = (k, t, n) => `<button class="b s ${confTab === k ? '' : 'o'}" data-act="mTab" data-t="${k}">${t}${n ? ` (${n})` : ''}</button>`;
  return `<div class="row" style="margin-bottom:10px;flex-wrap:wrap">${tab('conf', 'Confirmação')}${tab('pos', 'Pós-consulta', np)}${tab('sem', 'Sem consulta', ns)}${tab('aniv', 'Aniversário', na)}</div>`
    + (confTab === 'pos' ? vPos() : confTab === 'sem' ? vSem() : confTab === 'aniv' ? vAniv() : vConfirmar());
}
function vPos() {
  const l = posList();
  return `<p class="mut" style="margin-bottom:8px">Perguntar se os sintomas persistem ou sumiram. Aparecem consultas <b>atendidas</b> nos dias configurados no tipo de consulta (Ajustes).</p>`
    + (l.length ? l.map(({ a, d, due }) => { const p = patient(a.patientId);
      return `<div class="card"><div class="big">${esc(p?.nome)}</div>
      <div class="mut">${esc(type(a.typeId)?.nome || '')} em ${fmtD(a.date)} · ${d} dias depois${due < today() ? ` · atrasada ${daysBetween(due, today())} dia(s)` : ' · hoje'}<br>${esc(p?.telefone || 'sem telefone')}</div>
      <div class="row" style="margin-top:8px"><button class="b s g" data-act="waPos" data-id="${a.id}" data-d="${d}">💬 Perguntar como está</button>
      <button class="b s o" data-act="skipPos" data-id="${a.id}" data-d="${d}">Dispensar</button></div></div>`; }).join('')
      : '<div class="empty">Nenhum acompanhamento pendente.</div>');
}
function vSem() {
  const l = semList();
  return `<p class="mut" style="margin-bottom:8px">Pacientes sem consulta marcada e com a última consulta atendida há mais tempo que o definido no tipo (Ajustes).</p>`
    + (l.length ? l.map(({ p, a, dias }) => `<div class="card"><div class="big">${esc(p.nome)}</div>
      <div class="mut">Última consulta: ${fmtD(a.date)} (${esc(type(a.typeId)?.nome || '')}) · há ${dias} dias<br>${esc(p.telefone || 'sem telefone')}</div>
      <div class="row" style="margin-top:8px"><button class="b s g" data-act="waSem" data-id="${p.id}">💬 Perguntar se precisa de consulta</button>
      <button class="b s o" data-act="skipSem" data-id="${p.id}">Dispensar</button></div></div>`).join('')
      : '<div class="empty">Nenhum paciente por aqui.</div>');
}
function sendFU(kind, id, d) {
  const now = new Date().toISOString();
  if (kind === 'pos') {
    const it = posList().find(x => x.a.id === id && x.d === +d); if (!it) return;
    const url = waLink(patient(it.a.patientId)?.telefone, fillMsg(S.settings.msgPos, it.a, it.d));
    if (!url) return toast('Paciente sem telefone cadastrado');
    (it.a.posSent ||= {})[it.d] = now; save(); location.href = url; render();
  } else {
    const it = semList().find(x => x.p.id === id); if (!it) return;
    const url = waLink(it.p.telefone, fillMsg(S.settings.msgSem, it.a, it.dias));
    if (!url) return toast('Paciente sem telefone cadastrado');
    it.p.semSent = it.a.date; save(); location.href = url; render();
  }
}
function skipFU(kind, id, d) {
  if (kind === 'pos') { const a = S.appts.find(x => x.id === id); if (a) (a.posSent ||= {})[d] = 'dispensado'; }
  else { const it = semList().find(x => x.p.id === id); if (it) it.p.semSent = it.a.date; }
  save(); render();
}

/* ===== Confirmação por WhatsApp ===== */
function vConfirmar() {
  const list = dayAppts(confDay).filter(a => !['cancelada', 'atendida', 'faltou'].includes(a.status));
  return `<div class="nav-d"><button class="b o s" data-act="cGo" data-n="-1">‹</button>
    <input type="date" value="${confDay}" data-act="cPick"><button class="b o s" data-act="cGo" data-n="1">›</button>
    <button class="b s" data-act="cGo" data-n="0">Amanhã</button></div>
    <p class="mut" style="margin-bottom:8px">Toque em “Enviar” para abrir o WhatsApp Web com a mensagem pronta. Depois é só apertar enviar lá.</p>
    ${list.length ? list.map(a => { const p = patient(a.patientId);
      return `<div class="card"><div class="row"><div class="time">${a.time}</div>
      <div class="grow"><div class="big">${esc(p?.nome)}</div><div class="mut">${esc(p?.telefone || 'sem telefone')}${a.confirmSentAt ? ' · ✓ mensagem enviada' : ''}</div></div>
      <span class="badge ${a.status}">${STATUS[a.status]}</span></div>
      <div class="row" style="margin-top:8px"><button class="b s g" data-act="wa" data-id="${a.id}">💬 Enviar confirmação</button>
      ${a.status !== 'confirmada' ? `<button class="b s o" data-act="setSt" data-id="${a.id}" data-st="confirmada">Marcar confirmada</button>` : ''}
      <button class="b s r" data-act="setSt" data-id="${a.id}" data-st="cancelada">Cancelou</button></div></div>`; }).join('')
      : '<div class="empty">Nada pendente de confirmação para este dia.</div>'}`;
}
/* ===== Aniversário, lista de espera, bloqueios, pacotes, relatório ===== */
const fillP = (tpl, p) => tpl.replace(/\{nome\}/g, (p?.nome || '').split(' ')[0]).replace(/\{clinica\}/g, S.settings.clinica);
const fillSlot = (tpl, p, date, time) => fillP(tpl, p).replace(/\{data\}/g, fmtD(date)).replace(/\{dia\}/g, dow(date)).replace(/\{hora\}/g, time);
const endT = (t, m) => { const x = toMin(t) + m; return pad(Math.floor(x / 60) % 24) + ':' + pad(x % 60); };
// Consultas que já passaram e ainda estão como agendada/confirmada (ninguém marcou atendida ou faltou)
function pendentes() {
  const n = new Date(), t0 = ymd(n), hm = pad(n.getHours()) + ':' + pad(n.getMinutes());
  return S.appts.filter(a => ['agendada', 'confirmada'].includes(a.status) && (a.date < t0 || (a.date === t0 && endT(a.time, type(a.typeId)?.duracao || S.settings.slot) <= hm)))
    .sort((x, y) => (x.date + x.time).localeCompare(y.date + y.time));
}
function backupDue() {
  const d = +S.settings.backupDias, last = S.settings.lastBackup;
  if (!d || (!S.patients.length && !S.appts.length)) return false;
  return !last || daysBetween(last, today()) >= d;
}
function alertsHtml() {
  const pe = pendentes(), w = S.wait.length;
  const last = S.settings.lastBackup;
  return (pe.length ? `<div class="alert"><span>⚠ ${pe.length} consulta(s) passada(s) sem marcar como atendida ou faltou.</span><button class="b s" data-act="goPend">Ver</button></div>` : '')
    + (backupDue() ? `<div class="alert"><span>💾 ${last ? `Faz ${daysBetween(last, today())} dias do último backup.` : 'Você ainda não fez backup.'} Os dados ficam só neste aparelho.</span><button class="b s" data-act="export">Fazer backup</button></div>` : '')
    + `<div class="row" style="margin-bottom:8px"><button class="b s o" data-act="waitOpen">⏳ Lista de espera${w ? ` (${w})` : ''}</button><button class="b s o" data-act="newBlock">🚫 Bloquear horário</button></div>`;
}

// Aniversário: no dia ou até 3 dias depois, uma vez por ano
function anivList() {
  const t0 = today(), y = +t0.slice(0, 4), out = [];
  S.patients.forEach(p => { if (!p.nasc) return;
    const [by, m, d] = p.nasc.split('-').map(Number), bd = ymd(new Date(y, m - 1, d));
    if (bd <= t0 && bd >= addDays(t0, -3) && p.anivSent !== String(y)) out.push({ p, bd, age: y - by }); });
  return out.sort((a, b) => a.bd.localeCompare(b.bd));
}
function vAniv() {
  const l = anivList();
  return `<p class="mut" style="margin-bottom:8px">Pacientes que fazem aniversário hoje (ou nos últimos 3 dias) e ainda não receberam a mensagem. Usa a data de nascimento do cadastro.</p>`
    + (l.length ? l.map(({ p, bd, age }) => `<div class="card"><div class="big">${esc(p.nome)}</div>
      <div class="mut">${age} anos · ${bd === today() ? 'hoje' : fmtD(bd)}<br>${esc(p.telefone || 'sem telefone')}</div>
      <div class="row" style="margin-top:8px"><button class="b s g" data-act="waAniv" data-id="${p.id}">🎂 Enviar parabéns</button>
      <button class="b s o" data-act="skipAniv" data-id="${p.id}">Dispensar</button></div></div>`).join('')
      : '<div class="empty">Nenhum aniversário pendente.</div>');
}
function sendAniv(id, skip) {
  const it = anivList().find(x => x.p.id === id); if (!it) return;
  if (!skip) {
    const url = waLink(it.p.telefone, fillP(S.settings.msgAniv, it.p));
    if (!url) return toast('Paciente sem telefone cadastrado');
    it.p.anivSent = today().slice(0, 4); save(); location.href = url; render();
  } else { it.p.anivSent = today().slice(0, 4); save(); render(); }
}

// Lista de espera
const curSlot = () => ({ date: $('#wDate')?.value || addDays(today(), 1), time: $('#wTime')?.value || S.settings.inicio });
function waitModal(slot) {
  const sl = slot || { date: addDays(today(), 1), time: S.settings.inicio };
  modal('Lista de espera', `<p class="mut">Quando uma consulta for cancelada, o horário livre já vem preenchido aqui.</p>
    <div class="grid2"><div><label>Horário livre: data</label><input type="date" id="wDate" value="${sl.date}"></div><div><label>Hora</label><input type="time" id="wTime" value="${sl.time}"></div></div>
    ${S.wait.length ? S.wait.map(x => { const p = patient(x.patientId); return `<div class="card" style="margin-top:8px"><div class="big">${esc(p?.nome || 'Paciente removido')}</div>
      <div class="mut">Na lista desde ${fmtD(x.since)}${x.pref ? ' · ' + esc(x.pref) : ''}<br>${esc(p?.telefone || 'sem telefone')}</div>
      <div class="row" style="margin-top:8px"><button type="button" class="b s g" data-act="waitWA" data-id="${x.id}">💬 Oferecer horário</button>
      <button type="button" class="b s" data-act="waitSched" data-id="${x.id}">Agendar</button><button type="button" class="b s r" data-act="waitDel" data-id="${x.id}">Remover</button></div></div>`; }).join('') : '<p class="mut" style="margin:10px 0">Ninguém na lista.</p>'}
    <hr><h2>Adicionar à lista</h2><select id="wPat"><option value="">Paciente…</option>${patOpts()}</select>
    <label>Preferência (dia/horário)</label><input id="wPref" maxlength="100" placeholder="Ex.: manhãs, terças">
    <button type="button" class="b s" style="margin-top:8px" data-act="waitAdd">+ Adicionar</button>`, null);
}
function addWait(pid, pref) {
  if (S.wait.some(w => w.patientId === pid)) return false;
  S.wait.push({ id: uid(), patientId: pid, pref: (pref || '').trim().slice(0, 100), since: today() }); save(); return true;
}
const offerWait = a => { if (S.wait.length && a.date >= today()) setTimeout(() => waitModal({ date: a.date, time: a.time }), 250); };

// Bloqueio de horários (folga, férias, feriado, almoço)
const blocksOn = d => S.blocks.filter(b => b.from <= d && d <= b.to);
function blockConflict(date, time, typeId) {
  const s = toMin(time), e = s + (type(typeId)?.duracao || S.settings.slot);
  return blocksOn(date).find(b => !b.t1 || (toMin(b.t1) < e && s < toMin(b.t2)));
}
function editBlock(id, pre = {}) {
  const b = id ? S.blocks.find(x => x.id === id) : pre;
  modal(id ? 'Editar bloqueio' : 'Bloquear horário', `<div class="grid2"><div><label>De</label><input type="date" name="from" required value="${b.from || day}"></div><div><label>Até</label><input type="date" name="to" required value="${b.to || b.from || day}"></div></div>
    <div class="grid2"><div><label>Hora inicial</label><input type="time" name="t1" value="${b.t1 || ''}"></div><div><label>Hora final</label><input type="time" name="t2" value="${b.t2 || ''}"></div></div>
    <p class="mut">Deixe as horas em branco para bloquear o dia todo. Vale para todos os dias do período (ex.: almoço de 12:00 às 13:00 durante o ano).</p>
    <label>Motivo</label><input name="note" maxlength="100" value="${esc(b.note || '')}" placeholder="Ex.: férias, almoço, feriado">`, d => {
    if (d.to < d.from) { toast('A data final é antes da inicial'); return false; }
    if (!!d.t1 !== !!d.t2 || (d.t1 && d.t2 <= d.t1)) { toast('Informe hora inicial e final (final depois da inicial)'); return false; }
    const v = { from: d.from, to: d.to, t1: d.t1 || '', t2: d.t2 || '', note: (d.note || '').slice(0, 100) };
    if (id) Object.assign(b, v); else S.blocks.push({ id: uid(), ...v }); save(); day = d.from; toast('Bloqueio salvo');
  }, 'Salvar', id ? `<button type="button" class="b r" data-act="delBlock" data-id="${id}">Excluir</button>` : '');
}

// Prontuário (sem anexos) e pacotes de sessões
const noteHtml = n => `<div class="note"><b>${fmtD(n.date)}</b>${n.queixa ? `\n<b>Queixa:</b> ${esc(n.queixa)}` : ''}${n.diag ? `\n<b>Diagnóstico:</b> ${esc(n.diag)}` : ''}${n.presc ? `\n<b>Prescrição/conduta:</b> ${esc(n.presc)}` : ''}${n.text ? `\n${esc(n.text)}` : ''}</div>`;
const noteFields = `<label>Queixa principal</label><textarea name="queixa" style="min-height:50px"></textarea>
  <label>Diagnóstico / hipótese</label><textarea name="diag" style="min-height:50px"></textarea>
  <label>Prescrição / conduta</label><textarea name="presc" style="min-height:60px"></textarea>`;
function mkNote(d, date) {
  const n = { date, text: (d.note || '').trim(), queixa: (d.queixa || '').trim(), diag: (d.diag || '').trim(), presc: (d.presc || '').trim() };
  return n.text || n.queixa || n.diag || n.presc ? n : null;
}
function fullNote(id) {
  modal('Registro completo', noteFields + `<label>Anotações</label><textarea name="note"></textarea>`, d => {
    const n = mkNote(d, today()); if (!n) { toast('Preencha algum campo'); return false; }
    (patient(id).history ||= []).unshift(n); save(); setTimeout(() => patientCard(id), 0);
  });
}
const packsHtml = id => (S.packs.filter(k => k.patientId === id).map(k => `<div class="row sp" style="padding:6px 0;border-bottom:1px solid var(--bd);flex-wrap:nowrap"><span style="min-width:0">📦 ${esc(k.nome)} — <b>${k.used}/${k.total}</b> usadas${k.used >= k.total ? ' (encerrado)' : ` · restam ${k.total - k.used}`}</span><button type="button" class="b s r" data-act="delPack" data-id="${k.id}">✕</button></div>`).join('') || '<p class="mut">Nenhum pacote.</p>')
  + `<button type="button" class="b s" style="margin-top:6px" data-act="newPack" data-id="${id}">+ Novo pacote</button>`;
function newPack(id) {
  const p = patient(id);
  modal('Novo pacote de sessões', `<label>Nome do pacote</label><input name="nome" required maxlength="80" placeholder="Ex.: 10 sessões de fisioterapia">
    <div class="grid2"><div><label>Nº de sessões</label><input type="number" name="total" min="1" max="999" required value="10"></div><div><label>Valor total (R$)</label><input type="number" step="0.01" min="0" name="valor" value="0"></div></div>
    <label>Forma de pagamento</label><select name="method">${METHODS.map(m => `<option>${m}</option>`).join('')}</select>
    <label class="ck"><input type="checkbox" name="pay" checked> Receber agora (lança no caixa)</label>
    <p class="mut">Cada atendimento finalizado pode descontar uma sessão do pacote, sem cobrar de novo.</p>`, d => {
    const total = Math.min(999, Math.max(1, Math.floor(+d.total) || 1)), valor = Math.max(0, +d.valor || 0), k = { id: uid(), patientId: id, nome: d.nome.slice(0, 80), total, used: 0, valor, date: today() };
    S.packs.push(k);
    if (d.pay && valor > 0) addCash({ date: today(), desc: `Pacote ${k.nome} — ${p.nome}`, amount: valor, kind: 'in', method: d.method, packId: k.id });
    save(); toast('Pacote criado'); setTimeout(() => patientCard(id), 0);
  });
}

// Convênios (valor por tipo de consulta) e o que falta receber
function editConv(id) {
  const c = id ? S.convenios.find(x => x.id === id) : { precos: {} };
  modal(id ? 'Editar convênio' : 'Novo convênio', `<label>Nome do convênio</label><input name="nome" required maxlength="80" value="${esc(c.nome || '')}">
    <p class="mut" style="margin-top:8px">Valor que o convênio paga por tipo de consulta. Em branco = usa o valor padrão do tipo.</p>
    ${S.types.map(t => `<label>${esc(t.nome)} (padrão ${brl(t.preco)})</label><input type="number" step="0.01" min="0" name="p_${t.id}" value="${c.precos?.[t.id] ?? ''}">`).join('')}`, d => {
    const precos = {}; S.types.forEach(t => { const v = d['p_' + t.id]; if (v !== '' && v != null && Number.isFinite(+v)) precos[t.id] = Math.max(0, +v); });
    const v = { nome: d.nome.trim().slice(0, 80), precos };
    if (S.convenios.some(x => x.id !== id && x.nome.toLowerCase() === v.nome.toLowerCase())) { toast('Já existe um convênio com esse nome'); return false; }
    if (id) Object.assign(c, v); else S.convenios.push({ id: uid(), ...v }); save(); toast('Convênio salvo');
  }, 'Salvar', id ? `<button type="button" class="b r" data-act="delConv" data-id="${id}">Excluir</button>` : '');
}
function convGroups() {
  const g = {};
  S.appts.filter(a => a.status === 'atendida' && !a.paid && a.price > 0 && isConv(a.patientId)).forEach(a => {
    const raw = patient(a.patientId).convenio.trim(), nome = conv(raw)?.nome || raw, k = nome.toLowerCase(); (g[k] ||= { nome, l: [] }).l.push(a); });
  return Object.values(g);
}
function recvConv(key) {
  const g = convGroups().find(x => x.nome.toLowerCase() === key); if (!g) return;
  const tot = g.l.reduce((s, a) => s + a.price, 0);
  if (!confirm(`Registrar o recebimento de ${brl(tot)} do convênio ${g.nome} (${g.l.length} atendimento(s))?`)) return;
  g.l.forEach(a => { a.paid = true; S.cash.push({ id: uid(), date: today(), desc: `${type(a.typeId)?.nome || 'Consulta'} — ${patient(a.patientId)?.nome}`, amount: a.price, kind: 'in', method: 'Convênio', apptId: a.id }); });
  save(); render(); toast('Recebimento registrado');
}

// Relatório do caixa e planilha (CSV)
const periodCash = () => S.cash.filter(c => c.date >= cashFrom && c.date <= cashTo).sort((a, b) => a.date.localeCompare(b.date));
const cashType = c => { const a = S.appts.find(x => x.id === c.apptId); return a ? (type(a.typeId)?.nome || 'Consulta') : c.packId ? 'Pacotes' : 'Outros lançamentos'; };
function report() {
  const l = periodCash(), ins = l.filter(c => c.kind === 'in');
  const sum = (arr, f) => { const o = {}; arr.forEach(c => { const k = f(c); o[k] = (o[k] || 0) + c.amount; }); return o; };
  const rows = o => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `<div class="row sp" style="padding:3px 0"><span>${esc(k)}</span><b>${brl(v)}</b></div>`).join('') || '<p class="mut">Sem dados no período.</p>';
  const months = {}; l.forEach(c => { (months[c.date.slice(0, 7)] ||= { in: 0, out: 0 })[c.kind] += c.amount; });
  const mrows = Object.entries(months).sort().map(([m, v]) => `<div class="row sp" style="padding:3px 0"><span>${m.slice(5)}/${m.slice(0, 4)}</span><span class="mut">+${brl(v.in)} −${brl(v.out)}</span><b>${brl(v.in - v.out)}</b></div>`).join('') || '<p class="mut">Sem dados no período.</p>';
  const att = S.appts.filter(a => a.status === 'atendida' && a.date >= cashFrom && a.date <= cashTo).length;
  const rec = S.appts.filter(a => a.status === 'atendida' && !a.paid && a.price > 0), rp = rec.filter(a => !isConv(a.patientId)).reduce((s, a) => s + a.price, 0), rc = rec.filter(a => isConv(a.patientId)).reduce((s, a) => s + a.price, 0);
  modal(`Relatório ${fmtD(cashFrom)} a ${fmtD(cashTo)}`, `<p class="mut">${att} atendimento(s) no período.</p>
    <h2>Entradas por forma de pagamento</h2>${rows(sum(ins, c => c.method || 'Outro'))}
    <h2>Entradas por tipo de consulta</h2>${rows(sum(ins, cashType))}
    <h2>Por mês</h2>${mrows}
    <h2>Ainda a receber (hoje)</h2><div class="row sp"><span>Particular</span><b>${brl(rp)}</b></div><div class="row sp"><span>Convênios</span><b>${brl(rc)}</b></div>`, null, 'Salvar',
    `<button type="button" class="b s" data-act="csv">⬇ Planilha (CSV)</button>`);
}
function csv() {
  const cell = v => { v = String(v ?? ''); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  const val = n => n.toFixed(2).replace('.', ',');
  const lines = [['Data', 'Descrição', 'Tipo', 'Forma', 'Entrada', 'Saída'].map(cell).join(';'),
    ...periodCash().map(c => [fmtD(c.date), c.desc, cashType(c), c.method || '', c.kind === 'in' ? val(c.amount) : '', c.kind === 'out' ? val(c.amount) : ''].map(cell).join(';'))];
  download(`caixa-${cashFrom}-a-${cashTo}.csv`, '﻿' + lines.join('\r\n'), 'text/csv;charset=utf-8');
  toast('Planilha gerada. Tem nomes de pacientes: guarde com cuidado.');
}

function sendWA(id) {
  const a = S.appts.find(x => x.id === id), p = patient(a.patientId);
  const url = waLink(p?.telefone, fillMsg(S.settings.msgConfirma, a));
  if (!url) { toast('Paciente sem telefone cadastrado'); return; }
  a.confirmSentAt = new Date().toISOString(); save(); location.href = url; render();
}

/* ===== Pacientes ===== */
function vPacientes() {
  const k = q.toLowerCase(), list = S.patients.filter(p => !k || p.nome.toLowerCase().includes(k) || (p.telefone || '').includes(k)).sort((a, b) => a.nome.localeCompare(b.nome));
  return `<input id="q" type="search" placeholder="Buscar por nome ou telefone…" value="${esc(q)}" data-act="search" style="margin-bottom:10px">
    ${list.length ? list.map(p => `<div class="card row sp" data-act="patient" data-id="${p.id}" style="cursor:pointer">
      <div><div class="big">${esc(p.nome)}</div><div class="mut">${esc(p.telefone || '')}${p.convenio ? ' · ' + esc(p.convenio) : ''}</div></div><span class="mut">›</span></div>`).join('')
      : '<div class="empty">Nenhum paciente. Toque no + para cadastrar.</div>'}
    <button class="fab" data-act="newPatient">+</button>`;
}
function editPatient(id, after) {
  const p = id ? patient(id) : {};
  modal(id ? 'Editar paciente' : 'Novo paciente', `
    <label>Nome completo</label><input name="nome" required autocomplete="off" value="${esc(p.nome || '')}">
    <div class="grid2"><div><label>WhatsApp (com DDD)</label><input name="telefone" type="tel" inputmode="tel" value="${esc(p.telefone || '')}" placeholder="11999998888"></div>
    <div><label>Nascimento</label><input type="date" name="nasc" value="${p.nasc || ''}"></div></div>
    <div class="grid2"><div><label>CPF</label><input name="cpf" autocomplete="off" inputmode="numeric" value="${esc(p.cpf || '')}"></div>
    <div><label>Convênio</label><input name="convenio" list="dl-conv" value="${esc(p.convenio || '')}" placeholder="Particular"><datalist id="dl-conv">${S.convenios.map(c => `<option value="${esc(c.nome)}">`).join('')}</datalist></div></div>
    <label>Endereço</label><input name="endereco" autocomplete="off" value="${esc(p.endereco || '')}">
    <label>Observações / alergias</label><textarea name="obs">${esc(p.obs || '')}</textarea>`, d => {
    if (id) Object.assign(p, d); else { const np = { id: uid(), history: [], ...d }; S.patients.push(np); id = np.id; }
    save(); toast('Paciente salvo'); if (after) after(id);
  }, 'Salvar', id ? `<button type="button" class="b r" data-act="delPatient" data-id="${id}">Excluir</button>` : '');
}
function patientCard(id) {
  const p = patient(id), ap = S.appts.filter(a => a.patientId === id).sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
  const next = ap.filter(a => a.date >= today() && ['agendada', 'confirmada'].includes(a.status)).reverse()[0];
  const age = p.nasc ? Math.floor((Date.now() - parse(p.nasc)) / 31557600000) : null;
  modal(esc(p.nome), `
    <p class="mut">${esc(p.telefone || 'sem telefone')}${age != null ? ' · ' + age + ' anos' : ''}${p.convenio ? ' · ' + esc(p.convenio) : ''}${p.cpf ? ' · CPF ' + esc(p.cpf) : ''}</p>
    ${p.obs ? `<div class="note">⚠ ${esc(p.obs)}</div>` : ''}
    <p style="margin:8px 0">${next ? `<b>Próxima:</b> ${fmtD(next.date)} às ${next.time} (${KIND[next.kind]})` : '<span class="mut">Sem próxima consulta agendada</span>'}</p>
    <div class="row"><button type="button" class="b s" data-act="apptFor" data-id="${id}">+ Agendar</button>
    <button type="button" class="b s o" data-act="editPatient" data-id="${id}">Editar</button>
    <button type="button" class="b s o" data-act="patientData" data-id="${id}">⬇ Baixar dados do paciente</button>
    <button type="button" class="b s o" data-act="waitPat" data-id="${id}">⏳ Lista de espera</button>
    ${p.telefone ? `<a class="b s o" target="whatsapp_web" href="${waLink(p.telefone, '')}">💬 WhatsApp</a>` : ''}</div>
    <hr><h2>Anotações</h2>
    <div class="row"><input id="newNote" placeholder="Nova anotação…" class="grow"><button type="button" class="b s" data-act="addNote" data-id="${id}">Adicionar</button></div>
    <button type="button" class="b s o" style="margin-top:6px" data-act="fullNote" data-id="${id}">+ Registro completo (queixa, diagnóstico, prescrição)</button>
    <div style="margin-top:8px">${(p.history || []).map(noteHtml).join('') || '<p class="mut">Nenhuma anotação.</p>'}</div>
    <hr><h2>Pacotes de sessões</h2>${packsHtml(id)}
    <hr><h2>Histórico de consultas</h2>
    ${ap.map(a => `<div class="row sp" style="padding:4px 0;border-bottom:1px solid var(--bd)"><span>${fmtD(a.date)} ${a.time} · ${esc(type(a.typeId)?.nome || '')}</span><span class="badge ${a.status}">${STATUS[a.status]}</span></div>`).join('') || '<p class="mut">Sem consultas.</p>'}`, null);
}

/* ===== Caixa ===== */
function vCaixa() {
  const list = S.cash.filter(c => c.date >= cashFrom && c.date <= cashTo).sort((a, b) => b.date.localeCompare(a.date));
  const ent = list.filter(c => c.kind === 'in').reduce((s, c) => s + c.amount, 0), sai = list.filter(c => c.kind === 'out').reduce((s, c) => s + c.amount, 0);
  const byM = {}; list.filter(c => c.kind === 'in').forEach(c => byM[c.method] = (byM[c.method] || 0) + c.amount);
  const receber = S.appts.filter(a => a.status === 'atendida' && !a.paid && a.price > 0);
  const m0 = today().slice(0, 8) + '01';
  return `<div class="row" style="margin-bottom:8px"><input type="date" value="${cashFrom}" data-act="cashFrom" style="width:auto;flex:1"><span>até</span><input type="date" value="${cashTo}" data-act="cashTo" style="width:auto;flex:1"></div>
    <div class="row" style="margin-bottom:10px"><button class="b s o" data-act="cashRange" data-f="${today()}" data-t="${today()}">Hoje</button>
    <button class="b s o" data-act="cashRange" data-f="${addDays(today(), -6)}" data-t="${today()}">7 dias</button>
    <button class="b s o" data-act="cashRange" data-f="${m0}" data-t="${today()}">Mês</button></div>
    <div class="stats"><div class="stat"><b class="in">${brl(ent)}</b><span>Entradas</span></div><div class="stat"><b class="out">${brl(sai)}</b><span>Saídas</span></div><div class="stat"><b>${brl(ent - sai)}</b><span>Saldo</span></div></div>
    ${Object.keys(byM).length ? `<p class="mut" style="margin-bottom:8px">${Object.entries(byM).map(([m, v]) => `${m}: ${brl(v)}`).join(' · ')}</p>` : ''}
    ${(() => { const rp = receber.filter(a => !isConv(a.patientId)), gs = convGroups();
      return (rp.length ? `<div class="card"><h2>A receber (${rp.length})</h2>${rp.map(a => `<div class="row sp" style="padding:4px 0"><span>${fmtD(a.date)} · ${esc(patient(a.patientId)?.nome)}</span><button class="b s" data-act="receive" data-id="${a.id}">${brl(a.price)}</button></div>`).join('')}</div>` : '')
      + gs.map(g => `<div class="card"><h2>Convênio ${esc(g.nome)}: ${brl(g.l.reduce((s, a) => s + a.price, 0))}</h2>${g.l.map(a => `<div class="row sp" style="padding:3px 0"><span class="mut">${fmtD(a.date)} · ${esc(patient(a.patientId)?.nome)} · ${esc(type(a.typeId)?.nome || '')}</span><span>${brl(a.price)}</span></div>`).join('')}
        <button class="b s" style="margin-top:6px" data-act="recvConv" data-c="${esc(g.nome.toLowerCase())}">Marcar tudo como recebido</button></div>`).join(''); })()}
    <div class="row" style="margin-bottom:8px"><button class="b s g" data-act="newCash" data-k="in">+ Entrada</button><button class="b s r" data-act="newCash" data-k="out">− Saída</button><button class="b s o" data-act="report">📊 Relatório</button></div>
    ${list.length ? list.map(c => `<div class="card row sp"><div><div>${esc(c.desc)}</div><div class="mut">${fmtD(c.date)} · ${esc(c.method || '')}</div></div>
      <div class="row"><b class="${c.kind}">${c.kind === 'out' ? '−' : ''}${brl(c.amount)}</b><button class="b s o" data-act="delCash" data-id="${c.id}">✕</button></div></div>`).join('') : '<div class="empty">Sem lançamentos no período.</div>'}`;
}
function receive(id) {
  const a = S.appts.find(x => x.id === id), p = patient(a.patientId);
  modal(`Receber ${brl(a.price)}`, `<p>${esc(p?.nome)} — ${fmtD(a.date)}</p><label>Valor</label><input type="number" step="0.01" name="price" value="${a.price}">
    <label>Forma de pagamento</label><select name="method">${METHODS.map(m => `<option>${m}</option>`).join('')}</select>`, d => {
    a.price = +d.price; a.paid = true; addCash({ date: today(), desc: `${type(a.typeId)?.nome || 'Consulta'} — ${p?.nome}`, amount: a.price, kind: 'in', method: d.method, apptId: a.id }); toast('Recebido');
  }, 'Confirmar');
}
function newCash(kind) {
  modal(kind === 'in' ? 'Nova entrada' : 'Nova saída', `<label>Descrição</label><input name="desc" required>
    <div class="grid2"><div><label>Valor (R$)</label><input type="number" step="0.01" min="0.01" name="amount" required></div><div><label>Data</label><input type="date" name="date" value="${today()}"></div></div>
    <label>Forma</label><select name="method">${METHODS.map(m => `<option>${m}</option>`).join('')}</select>`, d => { addCash({ ...d, amount: +d.amount, kind }); toast('Lançado'); });
}

/* ===== Ajustes ===== */
function vConfig() {
  const s = S.settings;
  return `<div class="card"><h2>Consultório</h2>
    <label>Nome da clínica</label><input data-act="cfg" data-k="clinica" value="${esc(s.clinica)}">
    <div class="grid2"><div><label>Abre às</label><input type="time" data-act="cfg" data-k="inicio" value="${s.inicio}"></div><div><label>Fecha às</label><input type="time" data-act="cfg" data-k="fim" value="${s.fim}"></div></div></div>
    <div class="card"><h2>Tipos de consulta</h2>
    ${S.types.map(t => `<div class="row sp" style="padding:6px 0;border-bottom:1px solid var(--bd)"><div><b>${esc(t.nome)}</b><div class="mut">${t.duracao} min · ${brl(t.preco)}${t.retornoDias ? ` · retorno em ${t.retornoDias} dias` : ''}${(t.posDias || []).length ? ` · pós-consulta: ${t.posDias.join(', ')} dias` : ''}${t.semDias ? ` · alerta sem consulta: ${t.semDias} dias` : ''}</div></div>
    <button class="b s o" data-act="editType" data-id="${t.id}">Editar</button></div>`).join('')}
    <button class="b s" style="margin-top:8px" data-act="editType">+ Novo tipo</button></div>
    <div class="card"><h2>Mensagem de confirmação (WhatsApp)</h2>
    <p class="mut">Variáveis: {nome} {data} {dia} {hora} {tipo} {clinica}</p>
    <textarea data-act="cfg" data-k="msgConfirma" style="min-height:120px">${esc(s.msgConfirma)}</textarea></div>
    <div class="card"><h2>Mensagem de acompanhamento pós-consulta</h2>
    <p class="mut">Variáveis: {nome} {data} {tipo} {clinica} {dias} (dias desde a consulta). Os dias de envio são definidos em cada tipo de consulta.</p>
    <textarea data-act="cfg" data-k="msgPos" style="min-height:120px">${esc(s.msgPos)}</textarea></div>
    <div class="card"><h2>Mensagem para paciente sem consulta</h2>
    <p class="mut">Variáveis: {nome} {data} {tipo} {clinica} {dias} (dias desde a última consulta). O prazo é definido em cada tipo de consulta.</p>
    <textarea data-act="cfg" data-k="msgSem" style="min-height:120px">${esc(s.msgSem)}</textarea></div>
    <div class="card"><h2>Mensagem de aniversário</h2>
    <p class="mut">Variáveis: {nome} {clinica}. Usa a data de nascimento do cadastro do paciente.</p>
    <textarea data-act="cfg" data-k="msgAniv" style="min-height:100px">${esc(s.msgAniv)}</textarea></div>
    <div class="card"><h2>Mensagem da lista de espera</h2>
    <p class="mut">Variáveis: {nome} {data} {dia} {hora} {clinica}. Usada ao oferecer um horário livre.</p>
    <textarea data-act="cfg" data-k="msgEspera" style="min-height:100px">${esc(s.msgEspera)}</textarea></div>
    <div class="card"><h2>Convênios</h2>
    ${S.convenios.map(c => `<div class="row sp" style="padding:6px 0;border-bottom:1px solid var(--bd)"><div><b>${esc(c.nome)}</b><div class="mut">${Object.keys(c.precos || {}).length ? 'valores próprios em ' + Object.keys(c.precos).length + ' tipo(s)' : 'usa o valor padrão'}</div></div><button class="b s o" data-act="editConv" data-id="${c.id}">Editar</button></div>`).join('') || '<p class="mut">Nenhum convênio cadastrado. No cadastro do paciente, o campo Convênio sugere os nomes daqui.</p>'}
    <button class="b s" style="margin-top:8px" data-act="editConv">+ Novo convênio</button></div>
    <div class="card"><h2>Bloqueios de horário</h2>
    ${S.blocks.filter(b => b.to >= today()).sort((a, b) => a.from.localeCompare(b.from)).map(b => `<div class="row sp" style="padding:6px 0;border-bottom:1px solid var(--bd)"><div><b>${fmtD(b.from)}${b.to !== b.from ? ' a ' + fmtD(b.to) : ''}</b><div class="mut">${b.t1 ? b.t1 + '–' + b.t2 : 'Dia todo'}${b.note ? ' · ' + esc(b.note) : ''}</div></div><button class="b s o" data-act="editBlock" data-id="${b.id}">Editar</button></div>`).join('') || '<p class="mut">Nenhum bloqueio ativo.</p>'}
    <button class="b s" style="margin-top:8px" data-act="newBlock">+ Novo bloqueio</button></div>
    <div class="card"><h2>Segurança</h2>${lockCfg() ? `
    <label>Bloquear ao voltar para o app após</label><select data-act="lockMin">${[[0, 'Imediatamente'], [1, '1 minuto'], [5, '5 minutos'], [15, '15 minutos']].map(([m, t]) => `<option value="${m}" ${lockCfg().min === m ? 'selected' : ''}>${t}</option>`).join('')}</select>
    <div class="row" style="margin-top:8px"><button class="b s" data-act="lockNow">🔒 Bloquear agora</button><button class="b s o" data-act="pinChange">Alterar PIN</button><button class="b s r" data-act="pinRemove">Remover PIN</button></div>
    <div class="row" style="margin-top:8px"><button class="b s o" data-act="recNew">Gerar novo código de recuperação</button></div>`
    : '<p class="mut" style="margin-bottom:8px">Sem PIN: os dados ficam sem criptografia e qualquer pessoa com o celular desbloqueado abre o app.</p><button class="b s" data-act="pinCreate">Definir PIN</button>'}
    ${lockCfg() ? '<p class="mut" style="margin-top:8px">Os dados são criptografados com o seu PIN. Se esquecer o PIN, use o código de recuperação na tela do PIN. Sem o PIN, sem o código e sem backup, não há como recuperá-los.</p>' : ''}</div>
    <div class="card"><h2>Privacidade e dados (LGPD)</h2>
    <p class="mut" style="margin-bottom:8px">Os dados dos pacientes ficam só neste aparelho. ${supHtml()}</p>
    <div class="row"><button class="b s o" data-act="showTerms">Termos e privacidade</button><button class="b s" data-act="export">⬇ Baixar cópia dos dados</button><button class="b s r" data-act="eraseAll">Apagar todos os dados</button></div></div>
    <div class="card"><h2>Aplicativo</h2><div class="row sp"><span>Versão <b>${APP_VERSION}</b></span>
    <button class="b s o" data-act="checkUpdate">Verificar atualização</button></div></div>
    <div class="card"><h2>Backup</h2><p class="mut" style="margin-bottom:8px">Os dados ficam só neste aparelho. Faça backup com frequência. O arquivo é criptografado.</p>
    <label>Lembrar de fazer backup a cada</label><select data-act="cfg" data-k="backupDias">${[[0, 'Nunca lembrar'], [7, '7 dias'], [15, '15 dias'], [30, '30 dias']].map(([n, t]) => `<option value="${n}" ${+s.backupDias === n ? 'selected' : ''}>${t}</option>`).join('')}</select>
    <p class="mut" style="margin:6px 0 8px">${s.lastBackup ? 'Último backup: ' + fmtD(s.lastBackup) : 'Nenhum backup feito ainda.'}</p>
    <div class="row"><button class="b s" data-act="export">⬇ Exportar</button><label class="b s o" style="margin:0">⬆ Importar<input type="file" accept=".json" data-act="import" hidden></label></div></div>`;
}
function editType(id) {
  const t = id ? type(id) : {};
  modal(id ? 'Editar tipo' : 'Novo tipo', `<label>Nome</label><input name="nome" required value="${esc(t.nome || '')}">
    <div class="grid2"><div><label>Duração (min)</label><input type="number" name="duracao" min="5" value="${t.duracao || 30}"></div><div><label>Preço (R$)</label><input type="number" step="0.01" name="preco" value="${t.preco ?? 0}"></div></div>
    <label>Sugerir retorno após (dias, 0 = não)</label><input type="number" name="retornoDias" min="0" value="${t.retornoDias || 0}">
    <label>Acompanhamento pós-consulta: enviar mensagem após</label>
    <div class="row" style="flex-wrap:wrap;gap:14px">${POS_OPTS.map(n => `<label style="display:flex;gap:6px;align-items:center;margin:0"><input type="checkbox" name="pos${n}" style="width:auto" ${(t.posDias || []).includes(n) ? 'checked' : ''}>${n} dias</label>`).join('')}</div>
    <label>Alerta de paciente sem consulta após</label>
    <select name="semDias"><option value="0">Não avisar</option>${SEM_OPTS.map(n => `<option value="${n}" ${t.semDias === n ? 'selected' : ''}>${n} dias</option>`).join('')}</select>`, d => {
    const v = { nome: d.nome, duracao: +d.duracao, preco: +d.preco, retornoDias: +d.retornoDias, posDias: POS_OPTS.filter(n => d['pos' + n]), semDias: SEM_OPTS.includes(+d.semDias) ? +d.semDias : 0 };
    if (id) Object.assign(t, v); else S.types.push({ id: uid(), ...v }); save();
  }, 'Salvar', id ? `<button type="button" class="b r" data-act="delType" data-id="${id}">Excluir</button>` : '');
}

/* ===== Eventos ===== */
const ACT = {
  dayGo: el => { day = +el.dataset.n ? addDays(day, +el.dataset.n) : today(); render(); },
  dayPick: el => { day = el.value || today(); render(); },
  cGo: el => { confDay = +el.dataset.n ? addDays(confDay, +el.dataset.n) : addDays(today(), 1); render(); },
  cPick: el => { confDay = el.value; render(); },
  newAppt: () => newAppt(),
  editAppt: el => { const a = S.appts.find(x => x.id === el.dataset.id);
    modal('Editar consulta', apptForm(a), d => saveAppt(d, a.id), 'Salvar', `<button type="button" class="b r" data-act="cancelAppt" data-id="${a.id}">Cancelar consulta</button>`); },
  cancelAppt: el => { if (confirm('Cancelar esta consulta?')) { const a = S.appts.find(x => x.id === el.dataset.id); a.status = 'cancelada'; save(); dlg.close(); render(); offerWait(a); } },
  setSt: el => { const a = S.appts.find(x => x.id === el.dataset.id); a.status = el.dataset.st; save(); render(); if (a.status === 'cancelada') offerWait(a); },
  finish: el => finish(el.dataset.id),
  wa: el => sendWA(el.dataset.id),
  mTab: el => { confTab = el.dataset.t; render(); },
  goPend: () => { const p = pendentes()[0]; if (p) { day = p.date; render(); scrollTo(0, 0); } },
  waAniv: el => sendAniv(el.dataset.id), skipAniv: el => sendAniv(el.dataset.id, true),
  waitOpen: () => waitModal(), waitPat: el => { toast(addWait(el.dataset.id) ? 'Adicionado à lista de espera' : 'Já está na lista de espera'); },
  waitAdd: () => { const pid = $('#wPat').value; if (!pid) return toast('Escolha o paciente'); if (!addWait(pid, $('#wPref').value)) return toast('Já está na lista'); waitModal(curSlot()); },
  waitDel: el => { S.wait = S.wait.filter(w => w.id !== el.dataset.id); save(); waitModal(curSlot()); },
  waitWA: el => { const w = S.wait.find(x => x.id === el.dataset.id), p = patient(w?.patientId), sl = curSlot();
    const url = waLink(p?.telefone, fillSlot(S.settings.msgEspera, p, sl.date, sl.time)); if (!url) return toast('Paciente sem telefone cadastrado'); location.href = url; },
  waitSched: el => { const w = S.wait.find(x => x.id === el.dataset.id), sl = curSlot(); dlg.close(); newAppt({ patientId: w.patientId, date: sl.date, time: sl.time }); },
  newBlock: () => editBlock(null, { from: day, to: day }), editBlock: el => editBlock(el.dataset.id),
  delBlock: el => { if (confirm('Excluir este bloqueio?')) { S.blocks = S.blocks.filter(b => b.id !== el.dataset.id); save(); dlg.close(); render(); } },
  fullNote: el => fullNote(el.dataset.id), newPack: el => newPack(el.dataset.id),
  delPack: el => { const k = S.packs.find(x => x.id === el.dataset.id); if (k && confirm('Excluir este pacote? Os lançamentos do caixa são mantidos.')) { S.packs = S.packs.filter(x => x !== k); save(); patientCard(k.patientId); } },
  editConv: el => editConv(el.dataset.id), recvConv: el => recvConv(el.dataset.c),
  delConv: el => { if (confirm('Excluir este convênio? Os pacientes continuam com o nome digitado.')) { S.convenios = S.convenios.filter(c => c.id !== el.dataset.id); save(); dlg.close(); render(); } },
  report: () => report(), csv: () => csv(),
  waPos: el => sendFU('pos', el.dataset.id, el.dataset.d), waSem: el => sendFU('sem', el.dataset.id),
  skipPos: el => skipFU('pos', el.dataset.id, el.dataset.d), skipSem: el => skipFU('sem', el.dataset.id),
  receive: el => receive(el.dataset.id),
  quickPatient: () => { const keep = Object.fromEntries(new FormData($('#mf'))); editPatient(null, id => newAppt({ ...keep, patientId: id })); },
  search: el => { q = el.value; render(); },
  newPatient: () => editPatient(),
  patient: el => patientCard(el.dataset.id),
  editPatient: el => editPatient(el.dataset.id),
  delPatient: el => { if (confirm('Excluir o paciente, suas consultas e anotações? Os lançamentos do caixa são mantidos, sem o nome. Não dá para desfazer.')) { const id = el.dataset.id; const ids = S.appts.filter(a => a.patientId === id).map(a => a.id), pks = S.packs.filter(k => k.patientId === id).map(k => k.id); S.cash.forEach(c => { if (ids.includes(c.apptId) || pks.includes(c.packId)) { const k = c.desc.lastIndexOf(' — '); c.desc = (k >= 0 ? c.desc.slice(0, k) : c.desc) + ' — paciente excluído'; } }); S.patients = S.patients.filter(p => p.id !== id); S.packs = S.packs.filter(k => k.patientId !== id); S.wait = S.wait.filter(w => w.patientId !== id); S.appts = S.appts.filter(a => a.patientId !== id); save(); dlg.close(); render(); } },
  apptFor: el => newAppt({ patientId: el.dataset.id }),
  addNote: el => { const v = $('#newNote').value.trim(); if (!v) return; (patient(el.dataset.id).history ||= []).unshift({ date: today(), text: v }); save(); patientCard(el.dataset.id); },
  cashFrom: el => { cashFrom = el.value; render(); }, cashTo: el => { cashTo = el.value; render(); },
  cashRange: el => { cashFrom = el.dataset.f; cashTo = el.dataset.t; render(); },
  newCash: el => newCash(el.dataset.k),
  delCash: el => { if (confirm('Excluir lançamento?')) { const c = S.cash.find(x => x.id === el.dataset.id); const a = S.appts.find(x => x.id === c.apptId); if (a) a.paid = false; S.cash = S.cash.filter(x => x !== c); save(); render(); } },
  cfg: el => { S.settings[el.dataset.k] = el.value; save(); $('#clinicName').textContent = S.settings.clinica; },
  editType: el => editType(el.dataset.id),
  delType: el => { if (S.appts.some(a => a.typeId === el.dataset.id)) return toast('Há consultas usando este tipo'); S.types = S.types.filter(t => t.id !== el.dataset.id); save(); dlg.close(); render(); },
  lockNow: () => showLock('enter'),
  lockMin: el => { const c = lockCfg(); c.min = +el.value; localStorage.setItem(LOCK_KEY, JSON.stringify(c)); toast('Salvo'); },
  pinCreate: () => pinForm(false, true, 'Definir PIN', async d => { const code = await setPin(d.pin, 1); showRecoveryCode(code); }),
  pinChange: () => pinForm(true, true, 'Alterar PIN', d => setPin(d.pin, lockCfg().min)),
  recNew: () => pinForm(true, false, 'Gerar novo código de recuperação', async () => { const code = newRecCode(), c = lockCfg(); c.rec = await wrapDek(code, DR); localStorage.setItem(LOCK_KEY, JSON.stringify(c)); showRecoveryCode(code); }),
  pinRemove: () => pinForm(true, false, 'Remover PIN', () => clearPin()),
  checkUpdate: () => checkUpdate(true),
  applyUpdate: () => applyUpdate(),
  export: () => exportBackup(),
  import: el => importBackup(el),
  showTerms: () => modal('Termos de uso e privacidade', `<div class="termsbox" style="max-height:none;border:0;padding:0">${termsHtml()}</div>`, null),
  eraseAll: () => modal('Apagar todos os dados', `<p>Isto apaga <b>definitivamente</b> pacientes, agenda, caixa, ajustes e PIN deste aparelho, e desconecta seu acesso. Não dá para desfazer. Se precisar dos dados, <b>exporte um backup antes</b>.</p><label>Digite APAGAR para confirmar</label><input name="c" autocomplete="off">`, d => { if ((d.c || '').trim().toUpperCase() !== 'APAGAR') { toast('Digite APAGAR para confirmar'); return false; } localStorage.clear(); location.reload(); return false; }, 'Apagar tudo'),
  patientData: el => exportPatient(el.dataset.id)
};
document.addEventListener('click', e => { const el = e.target.closest('[data-act]'); if (!el || el.matches('input,textarea,select')) return; ACT[el.dataset.act]?.(el); });
document.addEventListener('change', e => { const el = e.target.closest('[data-act]'); if (el && el.matches('input,textarea,select') && el.dataset.act !== 'search' && el.dataset.act !== 'cfg') ACT[el.dataset.act]?.(el); });
document.addEventListener('input', e => { const el = e.target.closest('[data-act]'); if (el && (el.dataset.act === 'search' || el.dataset.act === 'cfg')) ACT[el.dataset.act](el); });

/* ===== Backup protegido e dados do paciente (LGPD) ===== */
function download(name, text, mime) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: mime })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
// O backup sempre sai cifrado: com a chave do PIN (se houver) ou com uma senha criada na hora.
async function exportBackup() {
  const c = lockCfg();
  if (c?.enc && DK) { // backup abre com o PIN ou com o código de recuperação
    await saveChain.catch(() => {});
    download(`backup-agenda-${today()}.json`, JSON.stringify({ app: 'agenda-clinica', v: 3, kek: c.kek, rec: c.rec, ...await encText(DK, JSON.stringify(S)) }), 'application/json');
    S.settings.lastBackup = today(); save();
    return toast('Backup protegido pelo seu PIN');
  }
  modal('Proteger o backup', `<p class="mut">O backup é criptografado. Crie uma senha para ele e guarde-a: sem a senha o arquivo não abre, e não há como recuperá-la.</p>
    <label>Senha do backup (mín. 6 caracteres)</label><input name="p" type="password" autocomplete="new-password" required>
    <label>Repita a senha</label><input name="p2" type="password" autocomplete="new-password" required>`, d => {
    if (d.p.length < 6) { toast('A senha deve ter pelo menos 6 caracteres'); return false; }
    if (d.p !== d.p2) { toast('As senhas não são iguais'); return false; }
    (async () => {
      const salt = newSalt();
      download(`backup-agenda-${today()}.json`, JSON.stringify({ app: 'agenda-clinica', v: 2, salt, iter: KDF_ITER, ...await encText(await deriveKey(d.p, salt, KDF_ITER), JSON.stringify(S)) }), 'application/json');
      S.settings.lastBackup = today(); save(); dlg.close(); render(); toast('Backup criptografado salvo');
    })();
    return false;
  }, 'Exportar');
}
async function importBackup(el) {
  const f = el.files[0]; el.value = ''; if (!f) return;
  let d; try { d = JSON.parse(await f.text()); } catch { return toast('Arquivo inválido'); }
  if (d && d.app === 'agenda-clinica' && d.ct) {
    const v3 = d.v === 3, bad = typeof d.iv !== 'string' || typeof d.ct !== 'string' || (v3 ? !okWrap(d.kek) : !okWrap({ ...d, iv: 'x', ct: 'x' }) || typeof d.salt !== 'string');
    if (bad) return toast('Arquivo inválido');
    modal('Backup protegido', `<label>${v3 ? 'PIN ou código de recuperação usado no backup' : 'Senha do backup'}</label><input name="p" type="text" autocomplete="off" autocapitalize="off" required style="-webkit-text-security:disc">`, x => {
      (async () => {
        let data;
        try {
          let key;
          if (v3) { let raw; try { raw = await unwrapDek(x.p, d.kek); } catch { if (!okWrap(d.rec)) throw 0; raw = await unwrapDek(normRec(x.p), d.rec); } key = await dekKey(raw); }
          else key = await deriveKey(x.p, d.salt, d.iter);
          data = JSON.parse(await decText(key, d));
        } catch { return toast('Senha incorreta ou arquivo danificado'); }
        dlg.close(); applyImport(data);
      })();
      return false;
    }, 'Abrir');
  } else applyImport(d); // backup antigo, sem proteção
}

function applyImport(raw) {
  let clean; try { clean = cleanData(raw); } catch { return toast('Arquivo inválido'); }
  if (!confirm(`Substituir TODOS os dados atuais pelo backup? (${clean.patients.length} paciente(s), ${clean.appts.length} consulta(s))`)) return;
  S = clean; save(); render(); toast('Backup restaurado');
}
// Só entra o que tem o formato esperado: ids, datas, horários e status são conferidos
// (esses campos vão para atributos HTML) e o texto é limitado em tamanho.
const reId = /^[\w-]{1,40}$/, reDate = /^\d{4}-\d{2}-\d{2}$/, reTime = /^\d{2}:\d{2}$/;
const tx = (v, n = 300) => typeof v === 'string' ? v.slice(0, n) : '';
const num = (v, def = 0) => Number.isFinite(+v) && v !== null && v !== '' ? +v : def;
function cleanData(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.patients) || !Array.isArray(d.appts)) throw new Error('formato');
  const arr = v => Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : [];
  const st = d.settings && typeof d.settings === 'object' ? d.settings : {};
  const out = structuredClone(DEF);
  out.settings = { clinica: tx(st.clinica, 100) || DEF.settings.clinica, slot: Math.max(5, num(st.slot, 30)), inicio: reTime.test(st.inicio) ? st.inicio : DEF.settings.inicio,
    fim: reTime.test(st.fim) ? st.fim : DEF.settings.fim, msgConfirma: tx(st.msgConfirma, 1500) || DEF.settings.msgConfirma,
    msgPos: tx(st.msgPos, 1500) || DEF.settings.msgPos, msgSem: tx(st.msgSem, 1500) || DEF.settings.msgSem,
    msgAniv: tx(st.msgAniv, 1500) || DEF.settings.msgAniv, msgEspera: tx(st.msgEspera, 1500) || DEF.settings.msgEspera,
    backupDias: [0, 7, 15, 30].includes(+st.backupDias) ? +st.backupDias : 7, lastBackup: reDate.test(st.lastBackup) ? st.lastBackup : '' };
  const types = arr(d.types).filter(t => reId.test(t.id)).map(t => ({ id: t.id, nome: tx(t.nome, 80), duracao: Math.max(5, num(t.duracao, 30)), preco: Math.max(0, num(t.preco)), retornoDias: Math.max(0, num(t.retornoDias)),
    posDias: Array.isArray(t.posDias) ? POS_OPTS.filter(n => t.posDias.map(Number).includes(n)) : [], semDias: SEM_OPTS.includes(+t.semDias) ? +t.semDias : 0 }));
  if (types.length) out.types = types;
  out.patients = arr(d.patients).filter(p => reId.test(p.id)).map(p => ({ id: p.id, nome: tx(p.nome, 120), telefone: tx(p.telefone, 30), nasc: reDate.test(p.nasc) ? p.nasc : '',
    cpf: tx(p.cpf, 20), convenio: tx(p.convenio, 80), endereco: tx(p.endereco, 200), obs: tx(p.obs, 1000),
    history: arr(p.history).filter(h => reDate.test(h.date)).map(h => ({ date: h.date, text: tx(h.text, 5000), queixa: tx(h.queixa, 2000), diag: tx(h.diag, 2000), presc: tx(h.presc, 3000) })),
    ...(/^\d{4}$/.test(p.anivSent) ? { anivSent: p.anivSent } : {}),
    ...(reDate.test(p.semSent) ? { semSent: p.semSent } : {}) }));
  out.appts = arr(d.appts).filter(a => reId.test(a.id) && reId.test(a.patientId) && reId.test(a.typeId) && reDate.test(a.date) && reTime.test(a.time)).map(a => ({
    id: a.id, patientId: a.patientId, typeId: a.typeId, date: a.date, time: a.time, kind: Object.hasOwn(KIND, a.kind) ? a.kind : 'consulta', status: Object.hasOwn(STATUS, a.status) ? a.status : 'agendada',
    price: Math.max(0, num(a.price)), paid: !!a.paid, notes: tx(a.notes, 300), ...(typeof a.confirmSentAt === 'string' ? { confirmSentAt: a.confirmSentAt.slice(0, 40) } : {}),
    ...(reId.test(a.packId) ? { packId: a.packId } : {}),
    ...(a.posSent && typeof a.posSent === 'object' ? { posSent: Object.fromEntries(POS_OPTS.filter(n => typeof a.posSent[n] === 'string').map(n => [n, a.posSent[n].slice(0, 40)])) } : {}) }));
  out.cash = arr(d.cash).filter(c => reId.test(c.id) && reDate.test(c.date)).map(c => ({ id: c.id, date: c.date, desc: tx(c.desc, 200), amount: Math.max(0, num(c.amount)),
    kind: c.kind === 'out' ? 'out' : 'in', method: tx(c.method, 40), ...(reId.test(c.apptId) ? { apptId: c.apptId } : {}), ...(reId.test(c.packId) ? { packId: c.packId } : {}) }));
  out.convenios = arr(d.convenios).filter(c => reId.test(c.id)).map(c => ({ id: c.id, nome: tx(c.nome, 80), precos: Object.fromEntries(Object.entries(c.precos && typeof c.precos === 'object' ? c.precos : {})
    .filter(([k, v]) => reId.test(k) && v !== '' && v !== null && Number.isFinite(+v)).slice(0, 100).map(([k, v]) => [k, Math.max(0, +v)])) }));
  out.blocks = arr(d.blocks).filter(b => reId.test(b.id) && reDate.test(b.from) && reDate.test(b.to)).map(b => ({ id: b.id, from: b.from, to: b.to,
    t1: reTime.test(b.t1) && reTime.test(b.t2) ? b.t1 : '', t2: reTime.test(b.t1) && reTime.test(b.t2) ? b.t2 : '', note: tx(b.note, 100) }));
  out.wait = arr(d.wait).filter(w => reId.test(w.id) && reId.test(w.patientId)).map(w => ({ id: w.id, patientId: w.patientId, pref: tx(w.pref, 100), since: reDate.test(w.since) ? w.since : today() }));
  out.packs = arr(d.packs).filter(k => reId.test(k.id) && reId.test(k.patientId)).map(k => { const total = Math.min(999, Math.max(1, Math.floor(num(k.total, 1)))); return { id: k.id, patientId: k.patientId, nome: tx(k.nome, 80), total, used: Math.min(total, Math.max(0, Math.floor(num(k.used)))), valor: Math.max(0, num(k.valor)), date: reDate.test(k.date) ? k.date : today() }; });
  return out;
}
// Cópia dos dados de UM paciente em texto legível (direito de acesso/portabilidade do titular)
function exportPatient(id) {
  const p = patient(id); if (!p) return;
  const ap = S.appts.filter(a => a.patientId === id).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const ids = ap.map(a => a.id), pks = S.packs.filter(k => k.patientId === id).map(k => k.id), pay = S.cash.filter(c => ids.includes(c.apptId) || pks.includes(c.packId));
  const lines = [`DADOS DO PACIENTE — ${S.settings.clinica}`, `Gerado em ${fmtD(today())}`, '',
    `Nome: ${p.nome}`, `Telefone: ${p.telefone || ''}`, `Nascimento: ${fmtD(p.nasc)}`, `CPF: ${p.cpf || ''}`, `Convênio: ${p.convenio || ''}`, `Endereço: ${p.endereco || ''}`, `Observações/alergias: ${p.obs || ''}`, '',
    'ANOTAÇÕES', ...((p.history || []).map(h => `- ${fmtD(h.date)}: ${[h.queixa && 'Queixa: ' + h.queixa, h.diag && 'Diagnóstico: ' + h.diag, h.presc && 'Prescrição/conduta: ' + h.presc, h.text].filter(Boolean).join(' | ')}`)), '', 'PACOTES DE SESSÕES',
    ...S.packs.filter(k => k.patientId === id).map(k => `- ${k.nome}: ${k.used}/${k.total} sessões usadas`), '', 'CONSULTAS',
    ...ap.map(a => `- ${fmtD(a.date)} ${a.time} · ${type(a.typeId)?.nome || ''} · ${STATUS[a.status]}${a.notes ? ' · ' + a.notes : ''}`), '', 'PAGAMENTOS',
    ...pay.map(c => `- ${fmtD(c.date)} · ${brl(c.amount)} · ${c.method || ''}`)];
  download(`dados-paciente-${p.nome.split(' ')[0].toLowerCase().replace(/[^a-z0-9]/g, '') || 'paciente'}.txt`, lines.join('\r\n'), 'text/plain;charset=utf-8');
  toast('Arquivo gerado. Entregue ao paciente por canal seguro.');
}

/* ===== Termos de uso e aviso de privacidade ===== */
const TERMS_V = '1.0', TERMS_KEY = 'agendaClinica.terms';
// Dados do fornecedor do app (aparecem nos termos se preenchidos). Ex.: { nome: 'Razão social', doc: 'CNPJ 00.000.000/0001-00' }
const LEGAL = { nome: '', doc: '' };
const termsOk = () => { try { return JSON.parse(localStorage.getItem(TERMS_KEY))?.v === TERMS_V; } catch { return false; } };
function termsHtml() {
  const forn = LEGAL.nome ? `${esc(LEGAL.nome)}${LEGAL.doc ? ' (' + esc(LEGAL.doc) + ')' : ''}` : 'O fornecedor do aplicativo';
  const acc = (() => { try { const t = JSON.parse(localStorage.getItem(TERMS_KEY)); return t ? `<p class="mut">Aceito na versão ${esc(t.v)} em ${esc(new Date(t.at).toLocaleString('pt-BR'))}.</p>` : ''; } catch { return ''; } })();
  return `<p class="mut">Versão ${TERMS_V}</p>
  <h3>1. O que é</h3><p>A Agenda Clínica é uma ferramenta de agenda, cadastro de pacientes e caixa simples para consultórios. Não emite nota fiscal e não substitui sistemas que a lei ou seu conselho profissional exijam.</p>
  <h3>2. Quem é responsável pelos dados dos pacientes</h3><p>A clínica ou o profissional que usa o app é o <b>controlador</b> dos dados dos pacientes que cadastra: decide a finalidade, a base legal (em regra, tutela da saúde e execução do atendimento) e responde por informar os pacientes e atender os pedidos deles. ${forn} fornece a ferramenta e <b>não acessa</b> os dados dos pacientes.</p>
  <h3>3. Quais dados e onde ficam</h3><ul>
  <li><b>Dados dos pacientes</b> (nome, telefone, CPF, nascimento, endereço, convênio, alergias, anotações, consultas e caixa) ficam <b>somente neste aparelho</b>. Não são enviados a nenhum servidor.</li>
  <li>Com PIN, esses dados são <b>criptografados</b> (AES-256) neste aparelho. Sem PIN, ficam sem criptografia.</li>
  <li><b>Acesso ao app</b>: o servidor guarda apenas seu e-mail, a senha em formato protegido (hash), a validade do acesso e a sessão. O endereço IP é guardado por até 24 horas só para limitar tentativas abusivas.</li>
  <li>O app é hospedado no GitHub Pages, que pode registrar dados técnicos de acesso (como o IP) conforme a política dele.</li></ul>
  <h3>4. WhatsApp</h3><p>Ao tocar em enviar confirmação, o app abre o WhatsApp com a mensagem pronta (nome, dia e hora). O envio passa a seguir as regras do WhatsApp. Envie somente a pacientes que tenham relação com a clínica e use o mínimo de informação necessário.</p>
  <h3>5. Suas responsabilidades</h3><ul><li>Use um aparelho seu, com bloqueio de tela, e defina um PIN.</li><li>Guarde o código de recuperação do PIN em lugar seguro, fora do celular. Ele é mostrado uma vez. Sem o PIN, sem o código e sem backup, ninguém consegue recuperar os dados (nem o fornecedor).</li><li>Faça backup com frequência: se o aparelho for perdido ou estragar, é o backup que salva seus dados.</li><li>Mantenha o sigilo profissional e cadastre só os dados necessários.</li><li>Não compartilhe sua senha de acesso.</li></ul>
  <h3>6. Direitos dos titulares</h3><p>Os pacientes podem pedir à clínica acesso, correção e exclusão dos seus dados. No app: em Pacientes, abra o paciente e use <i>Baixar dados do paciente</i> ou <i>Excluir</i>; em Ajustes, <i>Privacidade e dados</i> permite baixar um backup e apagar tudo. Ao excluir, respeite os prazos legais de guarda (por exemplo, de prontuários e documentos fiscais).</p>
  <h3>7. Incidentes</h3><p>Em caso de perda, roubo do aparelho ou acesso indevido, avise o suporte e avalie, como controlador, a comunicação aos pacientes e à ANPD (LGPD, art. 48).</p>
  <h3>8. Acesso e cobrança</h3><p>O uso depende de e-mail liberado e com acesso vigente. O app confirma isso periodicamente pela internet; sem conexão, continua funcionando por até 30 dias desde a última confirmação.</p>
  <h3>9. Contato e mudanças</h3><p>${supHtml()}</p><p>Se estes termos mudarem, o app pedirá novo aceite.</p>${acc}`;
}
function showTerms(done) {
  const L = $('#lock'); L.hidden = false;
  L.innerHTML = `<div class="lockbox wide"><img src="icon-192.png" width="64" height="64" alt=""><h2>Termos de uso e privacidade</h2>
    <div class="termsbox">${termsHtml()}</div>
    <label class="ck" style="text-align:left"><input type="checkbox" id="tck"> Li e concordo com os Termos de Uso e o Aviso de Privacidade</label>
    <button class="b" style="width:100%;margin-top:10px" id="tgo" disabled>Continuar</button></div>`;
  $('#tck').onchange = e => $('#tgo').disabled = !e.target.checked;
  $('#tgo').onclick = () => { localStorage.setItem(TERMS_KEY, JSON.stringify({ v: TERMS_V, at: new Date().toISOString() })); L.hidden = true; L.innerHTML = ''; done(); };
}

/* ===== Bloqueio por PIN ===== */
function showRecoveryCode(code, then) {
  if (dlg.open) dlg.close();
  const L = $('#lock'); L.hidden = false;
  L.innerHTML = `<div class="lockbox wide"><img src="icon-192.png" width="64" height="64" alt=""><h2>Guarde seu código de recuperação</h2>
    <p class="mut" style="margin-top:6px">Se esquecer o PIN, este código é a <b>única</b> forma de abrir seus dados. Ele aparece <b>só agora</b>. Guarde em lugar seguro, fora deste celular (gerenciador de senhas ou papel).</p>
    <div class="reccode">${fmtRec(code)}</div>
    <div class="row" style="justify-content:center"><button class="b s o" id="rcopy">Copiar</button><button class="b s o" id="rsave">Baixar .txt</button></div>
    <label class="ck" style="text-align:left;margin-top:10px"><input type="checkbox" id="rck"> Guardei o código em local seguro</label>
    <button class="b" style="width:100%;margin-top:10px" id="rgo" disabled>Continuar</button></div>`;
  $('#rcopy').onclick = () => navigator.clipboard?.writeText(fmtRec(code)).then(() => toast('Código copiado'), () => toast('Não foi possível copiar'));
  $('#rsave').onclick = () => download('codigo-recuperacao-agenda.txt', `Agenda Clínica - código de recuperação do PIN\r\n\r\n${fmtRec(code)}\r\n\r\nGuarde em lugar seguro e apague este arquivo do celular/computador depois. Quem tiver o código e o arquivo de dados consegue abrir os dados.\r\n`, 'text/plain;charset=utf-8');
  $('#rck').onchange = e => $('#rgo').disabled = !e.target.checked;
  $('#rgo').onclick = () => { L.hidden = true; L.innerHTML = ''; then?.(); };
}
function showForgot() {
  const L = $('#lock'), hasRec = !!lockCfg()?.rec;
  L.innerHTML = `<div class="lockbox"><img src="icon-192.png" width="72" height="72" alt=""><h2>Esqueci o PIN</h2>
    ${hasRec ? `<p class="mut">Digite o código de recuperação que você guardou e crie um novo PIN. Seus dados são mantidos.</p>
    <form id="rf"><input name="code" autocomplete="off" autocapitalize="characters" placeholder="Código de recuperação" required style="font-size:1rem;letter-spacing:.05em">
    <input name="pin" type="password" inputmode="numeric" maxlength="8" autocomplete="off" placeholder="Novo PIN (4 a 8 números)" required style="margin-top:8px;font-size:1rem;letter-spacing:0">
    <input name="pin2" type="password" inputmode="numeric" maxlength="8" autocomplete="off" placeholder="Repita o novo PIN" required style="margin-top:8px;font-size:1rem;letter-spacing:0">
    <p id="lmsg" class="out" style="min-height:1.3em;margin:6px 0"></p><button class="b" style="width:100%">Redefinir PIN</button></form>`
    : '<p class="mut">Este aparelho não tem código de recuperação. Sem ele, só é possível apagar os dados e começar de novo (restaurando um backup, se tiver).</p>'}
    <button class="b o s" style="margin-top:12px" id="rback">Voltar</button>
    <p style="margin-top:14px"><button class="b r s" id="rwipe">Não tenho o código: apagar tudo</button></p></div>`;
  $('#rback').onclick = () => showLock('enter');
  $('#rwipe').onclick = () => { if (confirm('Isto APAGA todos os dados deste aparelho (pacientes, agenda e caixa) e não dá para desfazer. Só faça se tiver um backup para restaurar. Apagar tudo?')) { localStorage.clear(); location.reload(); } };
  const f = $('#rf'); if (!f) return;
  f.onsubmit = async e => {
    e.preventDefault(); const msg = t => $('#lmsg').textContent = t;
    if (!validPin(f.pin.value)) return msg('Use de 4 a 8 números');
    if (f.pin.value !== f.pin2.value) return msg('Os PINs não são iguais');
    if (normRec(f.code.value).length !== 20) return msg('Código inválido: são 20 letras e números');
    msg('Verificando…');
    if (!await recoverWith(f.code.value, f.pin.value)) return msg('Código de recuperação incorreto');
    L.hidden = true; L.innerHTML = ''; render(); toast('PIN redefinido. Seus dados foram mantidos.');
  };
}
// Formato antigo (v1.4.1): o PIN era conferido por um hash simples e os dados ficavam sem cifra.
async function hashPin(pin, salt) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + pin));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
let pendingRec = null; // código de recuperação gerado na migração, ainda não mostrado
// Cria o PIN (gera a chave dos dados e o código de recuperação, que é devolvido) ou troca o PIN
// (só reembrulha a chave; devolve null). O PIN não é guardado: quem confere é a decifragem (AES-GCM).
async function setPin(pin, min) {
  const c = lockCfg();
  if (c?.enc && !DR) throw new Error('bloqueado');
  let raw = DR, code = null, rec = c?.rec || null;
  if (!raw) { raw = crypto.getRandomValues(new Uint8Array(32)); code = newRecCode(); rec = await wrapDek(code, raw); }
  const kek = await wrapDek(pin, raw), key = await dekKey(raw), txt = JSON.stringify(S);
  await enqueue(async () => {
    localStorage.setItem(ENC_KEY, JSON.stringify(await encText(key, txt)));
    localStorage.setItem(LOCK_KEY, JSON.stringify({ v: 2, enc: 1, min, kek, rec }));
    localStorage.removeItem(KEY);
  });
  DR = raw; DK = key; localStorage.removeItem(LOCK_FAIL);
  return code;
}
// Remove o PIN: volta a guardar os dados sem cifra (o usuário já confirmou o PIN atual).
async function clearPin() {
  await enqueue(async () => { localStorage.setItem(KEY, JSON.stringify(S)); localStorage.removeItem(ENC_KEY); localStorage.removeItem(LOCK_KEY); });
  DK = DR = null;
}
async function loadEnc(raw) {
  const key = await dekKey(raw);
  S = normalize(JSON.parse(await decText(key, JSON.parse(localStorage.getItem(ENC_KEY)))));
  DR = raw; DK = key; localStorage.removeItem(KEY);
}
// Tenta abrir os dados com o PIN. Se der certo, S e DK ficam na memória.
async function openWith(pin) {
  await saveChain.catch(() => {});
  const c = lockCfg(); if (!c) return false;
  if (c.hash) { // migração automática do formato antigo (gera também o código de recuperação)
    if (await hashPin(pin, c.salt) !== c.hash) return false;
    S = load(); pendingRec = await setPin(pin, c.min); return true;
  }
  try { await loadEnc(await unwrapDek(pin, c.kek)); return true; } catch { return false; } // falha não mexe no que já está aberto
}
// Esqueci o PIN: abre com o código de recuperação e já define o novo PIN.
async function recoverWith(code, newPin) {
  const c = lockCfg(); if (!c?.rec) return false;
  try { await loadEnc(await unwrapDek(normRec(code), c.rec)); } catch { return false; }
  await setPin(newPin, c.min); return true;
}
const validPin = p => /^\d{4,8}$/.test(p);

function showLock(mode) {
  if (dlg.open) dlg.close();
  const L = $('#lock'), create = mode === 'create';
  L.hidden = false;
  if (!create && lockCfg()?.enc) { DK = DR = null; S = structuredClone(DEF); render(); } // trancado: tira os dados da memória e da tela
  L.innerHTML = `<div class="lockbox"><img src="icon-192.png" width="72" height="72" alt="">
    <h2>${create ? 'Crie um PIN de acesso' : 'Agenda Clínica'}</h2>
    <p class="mut">${create ? 'De 4 a 8 números (use 6 ou mais). O PIN protege e criptografa os dados dos pacientes neste aparelho. Você receberá um código de recuperação para o caso de esquecer o PIN. Sem PIN, os dados ficam sem criptografia.' : 'Digite seu PIN para entrar'}</p>
    <form id="lf"><input name="pin" type="password" inputmode="numeric" autocomplete="off" maxlength="8" placeholder="PIN" required>
    ${create ? '<input name="pin2" type="password" inputmode="numeric" autocomplete="off" maxlength="8" placeholder="Repita o PIN" required style="margin-top:8px">' : ''}
    <p id="lmsg" class="out" style="min-height:1.3em;margin:6px 0"></p>
    <button class="b" style="width:100%">${create ? 'Salvar PIN' : 'Entrar'}</button></form>
    ${create ? '<button class="b o" style="width:100%;margin-top:8px" id="lskip">Agora não</button>'
             : '<button class="b o s" style="margin-top:12px" id="lforgot">Esqueci o PIN</button>'}</div>`;
  const msg = t => $('#lmsg').textContent = t, f = $('#lf');
  f.pin.focus();
  f.onsubmit = async e => {
    e.preventDefault();
    const pin = f.pin.value;
    if (create) {
      if (!validPin(pin)) return msg('Use de 4 a 8 números');
      if (pin !== f.pin2.value) return msg('Os PINs não são iguais');
      const code = await setPin(pin, 1); render(); showRecoveryCode(code, () => toast('PIN criado')); return;
    }
    const fail = JSON.parse(localStorage.getItem(LOCK_FAIL) || '{"n":0,"until":0}');
    if (Date.now() < fail.until) return msg(`Muitas tentativas. Aguarde ${Math.ceil((fail.until - Date.now()) / 1000)}s`);
    $('#lmsg').textContent = 'Verificando…';
    if (await openWith(pin)) {
      localStorage.removeItem(LOCK_FAIL); render();
      if (pendingRec) { const code = pendingRec; pendingRec = null; return showRecoveryCode(code, () => toast('Seus dados agora são criptografados')); }
      L.hidden = true; L.innerHTML = ''; return;
    }
    fail.n++; if (fail.n % 5 === 0) fail.until = Date.now() + 30000;
    localStorage.setItem(LOCK_FAIL, JSON.stringify(fail)); f.pin.value = '';
    msg(fail.until > Date.now() ? 'Muitas tentativas. Aguarde 30s' : 'PIN incorreto');
  };
  $('#lskip')?.addEventListener('click', () => { localStorage.setItem(LOCK_SKIP, '1'); L.hidden = true; L.innerHTML = ''; });
  $('#lforgot')?.addEventListener('click', showForgot);
}
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  const c = lockCfg(); if (!c) return;
  if (document.hidden) hiddenAt = Date.now();
  else if (hiddenAt && Date.now() - hiddenAt >= c.min * 60000 && $('#lock').hidden) showLock('enter');
});
function pinForm(withOld, withNew, title, then) {
  modal(title, `${withOld ? '<label>PIN atual</label><input name="old" type="password" inputmode="numeric" maxlength="8" required>' : ''}
    ${withNew ? '<label>Novo PIN (4 a 8 números)</label><input name="pin" type="password" inputmode="numeric" maxlength="8" required><label>Repita o novo PIN</label><input name="pin2" type="password" inputmode="numeric" maxlength="8" required>' : ''}`, d => {
    (async () => {
      if (withOld && !await openWith(d.old)) return toast('PIN atual incorreto');
      if (withNew && !validPin(d.pin)) return toast('Use de 4 a 8 números');
      if (withNew && d.pin !== d.pin2) return toast('Os PINs não são iguais');
      await then(d); dlg.close(); render();
    })();
    return false;
  }, 'Confirmar');
}

/* ===== Licença (e-mail liberado no servidor + senha) ===== */
const API = 'https://app-agenda.rafpi.com.br/api.php';
const LIC_KEY = 'agendaClinica.license', SUP_KEY = 'agendaClinica.suporte', LIC_GRACE_DIAS = 30;
const getLic = () => { try { return JSON.parse(localStorage.getItem(LIC_KEY)); } catch { return null; } };
async function api(action, body) {
  const r = await fetch(`${API}?a=${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (r.status >= 500) throw new Error('server');
  if (j.suporte !== undefined) localStorage.setItem(SUP_KEY, j.suporte || '');
  return j;
}
const supHtml = () => { const s = localStorage.getItem(SUP_KEY); return s ? `Dúvidas ou problemas? Escreva para <a href="mailto:${esc(s)}">${esc(s)}</a>` : 'Dúvidas ou problemas? Entre em contato com o suporte.'; };

// Tela de bloqueio com mensagem e "Tentar novamente" (acesso inativo ou sem conferência há muito tempo)
function showBlocked(titulo, texto) {
  if (dlg.open) dlg.close();
  const L = $('#lock'); L.hidden = false;
  L.innerHTML = `<div class="lockbox"><img src="icon-192.png" width="72" height="72" alt=""><h2>${esc(titulo)}</h2>
    <p style="margin:8px 0">${esc(texto)}</p><p class="mut" style="margin-bottom:14px">${supHtml()}</p>
    <button class="b" style="width:100%" id="lretry">Tentar novamente</button>
    <button class="b o s" style="margin-top:10px" id="lother">Entrar com outro e-mail</button><p id="lmsg" class="out" style="margin-top:8px"></p></div>`;
  $('#lretry').onclick = async () => { $('#lmsg').textContent = 'Verificando…'; const ok = await verifyLicense(true); if (ok === false) $('#lmsg').textContent = 'Acesso ainda não liberado.'; else if (ok === null) $('#lmsg').textContent = 'Sem conexão com a internet.'; };
  $('#lother').onclick = () => { localStorage.removeItem(LIC_KEY); showLicense(boot); };
}

function showLicense(done, aviso = '') {
  if (dlg.open) dlg.close();
  const L = $('#lock'); L.hidden = false;
  L.innerHTML = `<div class="lockbox"><img src="icon-192.png" width="72" height="72" alt="">
    <h2>Acesso ao app</h2><p class="mut" id="lstep">${esc(aviso) || 'Digite o e-mail cadastrado para entrar.'}</p>
    <form id="lf"><input name="email" type="email" autocomplete="username" placeholder="seu@email.com" required style="font-size:1rem;letter-spacing:0">
    <input name="senha" type="password" autocomplete="current-password" placeholder="Senha" hidden style="font-size:1rem;letter-spacing:0;margin-top:8px">
    <input name="senha2" type="password" autocomplete="new-password" placeholder="Repita a senha" hidden style="font-size:1rem;letter-spacing:0;margin-top:8px">
    <p id="lmsg" class="out" style="min-height:1.3em;margin:6px 0"></p>
    <button class="b" style="width:100%" id="lbtn">Continuar</button></form>
    <button class="b o s" style="margin-top:10px" id="lback" hidden>Trocar e-mail</button>
    <p class="mut" id="lsup" style="margin-top:14px;font-size:.8rem">${supHtml()}</p></div>`;
  const f = $('#lf'), msg = t => $('#lmsg').innerHTML = t, btn = $('#lbtn');
  let step = 'email';
  const show = (...n) => { for (const k of ['senha', 'senha2']) { f[k].hidden = !n.includes(k); f[k].required = n.includes(k); } };
  $('#lback').onclick = () => { step = 'email'; show(); f.email.hidden = false; f.email.readOnly = false; btn.textContent = 'Continuar'; $('#lback').hidden = true; msg(''); $('#lstep').textContent = 'Digite o e-mail cadastrado para entrar.'; };
  f.onsubmit = async e => {
    e.preventDefault(); msg(''); btn.disabled = true;
    try {
      if (step === 'email') {
        const r = await api('status', { email: f.email.value });
        if (!r.ok) return msg(esc(r.erro || 'Não foi possível verificar o e-mail'));
        if (r.estado === 'bloqueado') return msg(`E-mail não liberado ou acesso vencido.<br>Entre em contato com o suporte${r.suporte ? ' por e-mail: <a href="mailto:' + esc(r.suporte) + '">' + esc(r.suporte) + '</a>' : ''}.`), $('#lsup').innerHTML = supHtml();
        f.email.readOnly = true; $('#lback').hidden = false; $('#lsup').innerHTML = supHtml();
        if (r.estado === 'criar_senha') { step = 'register'; show('senha', 'senha2'); f.senha.autocomplete = 'new-password'; f.senha.placeholder = 'Crie uma senha (mín. 8 caracteres)'; btn.textContent = 'Criar senha e entrar'; $('#lstep').textContent = 'E-mail liberado! Crie sua senha de acesso.'; }
        else { step = 'login'; show('senha'); btn.textContent = 'Entrar'; $('#lstep').textContent = 'Digite sua senha.'; }
        f.senha.focus();
      } else {
        if (step === 'register' && f.senha.value !== f.senha2.value) return msg('As senhas não são iguais');
        if (step === 'register' && f.senha.value.length < 8) return msg('A senha deve ter pelo menos 8 caracteres');
        const r = await api(step, { email: f.email.value, senha: f.senha.value });
        if (!r.ok) return msg(esc(r.erro || 'Não foi possível entrar'));
        localStorage.setItem(LIC_KEY, JSON.stringify({ token: r.token, email: f.email.value.trim().toLowerCase(), until: r.until, checkedAt: Date.now() }));
        L.hidden = true; L.innerHTML = ''; toast('Acesso liberado'); done();
      }
    } catch { msg('Sem conexão com o servidor. Verifique a internet e tente de novo.'); }
    finally { btn.disabled = false; }
  };
}

// Retorna true (liberado), false (bloqueado) ou null (sem internet)
let licChecking = false;
async function verifyLicense(manual) {
  const l = getLic(); if (!l || licChecking) return true;
  licChecking = true;
  try {
    const r = await api('check', { token: l.token });
    if (r.ok && r.valid) {
      localStorage.setItem(LIC_KEY, JSON.stringify({ ...l, until: r.until, checkedAt: Date.now() }));
      if (manual) { $('#lock').hidden = true; $('#lock').innerHTML = ''; boot(); }
      return true;
    }
    if (r.ok && r.valid === false) {
      if (r.motivo === 'sessao') { localStorage.removeItem(LIC_KEY); showLicense(boot, 'Entre novamente para continuar.'); }
      else showBlocked('Acesso não está ativo', 'Seu acesso expirou ou foi bloqueado. Entre em contato com o suporte por e-mail para regularizar.');
      return false;
    }
    return true;
  } catch {
    // Sem internet: mantém o uso por até 30 dias desde a última confirmação
    if (Date.now() - l.checkedAt > LIC_GRACE_DIAS * 86400000) showBlocked('Confirme seu acesso', 'Faz mais de 30 dias que o acesso não é confirmado. Conecte-se à internet e toque em "Tentar novamente".');
    return null;
  } finally { licChecking = false; }
}
document.addEventListener('visibilitychange', () => { const l = getLic(); if (!document.hidden && l && Date.now() - l.checkedAt > 600000) verifyLicense(); });

/* ===== Atualização do app ===== */
async function checkUpdate(manual) {
  try {
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    const v = (await r.json()).version;
    if (v !== APP_VERSION) { $('#update').hidden = false; $('#update span').textContent = `Nova versão ${v} disponível`; }
    else if (manual) toast('Você já está na versão mais recente');
  } catch (e) { if (manual) toast('Sem internet para verificar'); }
}
async function applyUpdate() {
  try {
    await Promise.all(['index.html', 'app.js', 'styles.css', 'sw.js', 'manifest.webmanifest', 'version.json'].map(f => fetch(f, { cache: 'reload' })));
    const reg = await navigator.serviceWorker?.getRegistration(); await reg?.update();
  } catch (e) {}
  localStorage.setItem('agendaClinica.updated', '1');
  location.reload();
}
if (localStorage.getItem('agendaClinica.updated')) { localStorage.removeItem('agendaClinica.updated'); setTimeout(() => toast('App atualizado para a versão ' + APP_VERSION), 400); }
checkUpdate();
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkUpdate(); });

render();
function boot() { if (lockCfg()) showLock('enter'); else if (!localStorage.getItem(LOCK_SKIP)) showLock('create'); }
const start = () => { if (!getLic()) showLicense(boot); else { boot(); verifyLicense(); } };
if (!termsOk()) showTerms(start); else start();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
