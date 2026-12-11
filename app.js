'use strict';
const APP_VERSION = '1.4.0'; // manter igual ao version.json
/* ===== Dados (localStorage) ===== */
const KEY = 'agendaClinica.v1';
const DEF = {
  settings: {
    clinica: 'Minha Clínica', slot: 30, inicio: '08:00', fim: '18:00',
    msgConfirma: 'Olá, {nome}! Aqui é da {clinica}. Passando para confirmar sua consulta ({tipo}) {dia}, {data}, às {hora}. Pode confirmar sua presença? Responda SIM para confirmar ou avise se precisar remarcar. 😊'
  },
  patients: [], types: [
    { id: 't1', nome: 'Consulta', duracao: 30, preco: 200, retornoDias: 30 },
    { id: 't2', nome: 'Retorno', duracao: 20, preco: 0, retornoDias: 0 },
    { id: 't3', nome: 'Revisão', duracao: 20, preco: 100, retornoDias: 0 }
  ], appts: [], cash: []
};
let S = load();
function load() {
  try { const d = JSON.parse(localStorage.getItem(KEY)); if (d) return { ...structuredClone(DEF), ...d, settings: { ...DEF.settings, ...d.settings } }; } catch (e) {}
  return structuredClone(DEF);
}
const save = () => localStorage.setItem(KEY, JSON.stringify(S));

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
const STATUS = { agendada: 'Agendada', confirmada: 'Confirmada', atendida: 'Atendida', faltou: 'Faltou', cancelada: 'Cancelada' };
const KIND = { consulta: 'Consulta', retorno: 'Retorno', revisao: 'Revisão' };
const METHODS = ['Dinheiro', 'Pix', 'Cartão débito', 'Cartão crédito', 'Convênio', 'Outro'];

function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2400); }

function waLink(phone, text) {
  let n = String(phone || '').replace(/\D/g, '');
  if (!n) return null;
  if (n.length <= 11) n = '55' + n;
  return `https://wa.me/${n}?text=${encodeURIComponent(text)}`;
}
function fillMsg(tpl, a) {
  const p = patient(a.patientId), t = type(a.typeId);
  return tpl.replace(/\{nome\}/g, (p?.nome || '').split(' ')[0]).replace(/\{clinica\}/g, S.settings.clinica)
    .replace(/\{tipo\}/g, t?.nome || KIND[a.kind]).replace(/\{data\}/g, fmtD(a.date)).replace(/\{dia\}/g, dow(a.date)).replace(/\{hora\}/g, a.time);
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
dlg.addEventListener('click', e => { if (e.target.matches('[data-close]')) dlg.close(); });

/* ===== Navegação ===== */
let view = 'agenda', day = today(), confDay = addDays(today(), 1), cashFrom = today(), cashTo = today(), q = '';
const TITLES = { agenda: 'Agenda', confirmar: 'Confirmar consultas', pacientes: 'Pacientes', caixa: 'Caixa', config: 'Ajustes' };
$('#nav').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { view = b.dataset.view; render(); scrollTo(0, 0); } });

function render() {
  $('#title').textContent = TITLES[view];
  $('#clinicName').textContent = S.settings.clinica;
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('on', b.dataset.view === view));
  $('#app').innerHTML = { agenda: vAgenda, confirmar: vConfirmar, pacientes: vPacientes, caixa: vCaixa, config: vConfig }[view]();
  if (view === 'pacientes') { const i = $('#q'); if (i && q) { i.focus(); i.setSelectionRange(q.length, q.length); } }
}

/* ===== Agenda ===== */
const dayAppts = d => S.appts.filter(a => a.date === d).sort((a, b) => a.time.localeCompare(b.time));
function vAgenda() {
  const list = dayAppts(day), ativos = list.filter(a => a.status !== 'cancelada');
  return `<div class="nav-d"><button class="b o s" data-act="dayGo" data-n="-1">‹</button>
    <input type="date" value="${day}" data-act="dayPick"><button class="b o s" data-act="dayGo" data-n="1">›</button>
    <button class="b s" data-act="dayGo" data-n="0">Hoje</button></div>
    <p class="mut" style="margin-bottom:8px">${dow(day)} · ${ativos.length} consulta(s)</p>
    ${list.length ? list.map(apptCard).join('') : '<div class="empty">Nenhuma consulta neste dia.<br>Toque no + para agendar.</div>'}
    <button class="fab" data-act="newAppt" title="Nova consulta">+</button>`;
}
function apptCard(a) {
  const p = patient(a.patientId), t = type(a.typeId), open = !['atendida', 'faltou', 'cancelada'].includes(a.status);
  return `<div class="card appt ${a.status}"><div class="row">
    <div class="time">${a.time}</div>
    <div class="grow"><div class="big">${esc(p?.nome || 'Paciente removido')}</div>
      <div class="mut">${esc(t?.nome || '')} · ${KIND[a.kind]}${a.paid ? ' · 💵 pago' : ''}${a.notes ? ' · ' + esc(a.notes) : ''}</div></div>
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
  const price = type(d.typeId)?.preco || 0;
  if (id) Object.assign(S.appts.find(a => a.id === id), { ...d });
  else S.appts.push({ id: uid(), status: 'agendada', price, paid: false, ...d });
  if (id) { const a = S.appts.find(x => x.id === id); if (!a.paid && a.status !== 'atendida') a.price = price; }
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
  modal(`Atender: ${esc(p?.nome)}`, `
    <div class="grid2"><div><label>Valor (R$)</label><input type="number" step="0.01" min="0" name="price" value="${a.price ?? t?.preco ?? 0}"></div>
    <div><label>Forma de pagamento</label><select name="method">${METHODS.map(m => `<option>${m}</option>`).join('')}</select></div></div>
    <label class="ck"><input type="checkbox" name="pay" checked> Receber agora (lança no caixa)</label>
    <label>Anotação do atendimento (prontuário)</label><textarea name="note"></textarea>
    <hr><h2>Próximos agendamentos</h2>
    <div class="grid2"><div><label>Retorno em</label><input type="date" name="retDate" value="${ret}"></div>
    <div><label>Hora</label><input type="time" name="retTime" value="${a.time}"></div></div>
    <div class="grid2"><div><label>Revisão em</label><input type="date" name="revDate"></div>
    <div><label>Hora</label><input type="time" name="revTime" value="${a.time}"></div></div>
    <p class="mut">Deixe a data em branco para não agendar.</p>`, d => {
    a.status = 'atendida'; a.price = +d.price || 0;
    if (d.pay && a.price > 0) addCash({ date: today(), desc: `${t?.nome || 'Consulta'} — ${p?.nome}`, amount: a.price, kind: 'in', method: d.method, apptId: a.id }), a.paid = true;
    if (d.note?.trim()) (p.history ||= []).unshift({ date: a.date, text: d.note.trim() });
    const mk = (date, time, kind, tName) => {
      if (!date) return;
      const ty = S.types.find(x => x.nome.toLowerCase() === tName) || t;
      if (conflict(date, time, ty.id) && !confirm(`Horário ${fmtD(date)} ${time} já ocupado. Agendar mesmo assim?`)) return;
      S.appts.push({ id: uid(), patientId: a.patientId, typeId: ty.id, date, time, kind, status: 'agendada', price: ty.preco, paid: false, notes: '' });
    };
    mk(d.retDate, d.retTime, 'retorno', 'retorno'); mk(d.revDate, d.revTime, 'revisao', 'revisão');
    save(); toast('Atendimento finalizado');
  }, 'Finalizar');
}
function addCash(c) { S.cash.push({ id: uid(), ...c }); save(); }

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
    <label>Nome completo</label><input name="nome" required value="${esc(p.nome || '')}">
    <div class="grid2"><div><label>WhatsApp (com DDD)</label><input name="telefone" type="tel" inputmode="tel" value="${esc(p.telefone || '')}" placeholder="11999998888"></div>
    <div><label>Nascimento</label><input type="date" name="nasc" value="${p.nasc || ''}"></div></div>
    <div class="grid2"><div><label>CPF</label><input name="cpf" value="${esc(p.cpf || '')}"></div>
    <div><label>Convênio</label><input name="convenio" value="${esc(p.convenio || '')}" placeholder="Particular"></div></div>
    <label>Endereço</label><input name="endereco" value="${esc(p.endereco || '')}">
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
    ${p.telefone ? `<a class="b s o" target="whatsapp_web" href="${waLink(p.telefone, '')}">💬 WhatsApp</a>` : ''}</div>
    <hr><h2>Anotações</h2>
    <div class="row"><input id="newNote" placeholder="Nova anotação…" class="grow"><button type="button" class="b s" data-act="addNote" data-id="${id}">Adicionar</button></div>
    <div style="margin-top:8px">${(p.history || []).map(n => `<div class="note"><b>${fmtD(n.date)}</b>\n${esc(n.text)}</div>`).join('') || '<p class="mut">Nenhuma anotação.</p>'}</div>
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
    ${receber.length ? `<div class="card"><h2>A receber (${receber.length})</h2>${receber.map(a => `<div class="row sp" style="padding:4px 0"><span>${fmtD(a.date)} · ${esc(patient(a.patientId)?.nome)}</span><button class="b s" data-act="receive" data-id="${a.id}">${brl(a.price)}</button></div>`).join('')}</div>` : ''}
    <div class="row" style="margin-bottom:8px"><button class="b s g" data-act="newCash" data-k="in">+ Entrada</button><button class="b s r" data-act="newCash" data-k="out">− Saída</button></div>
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
    ${S.types.map(t => `<div class="row sp" style="padding:6px 0;border-bottom:1px solid var(--bd)"><div><b>${esc(t.nome)}</b><div class="mut">${t.duracao} min · ${brl(t.preco)}${t.retornoDias ? ` · retorno em ${t.retornoDias} dias` : ''}</div></div>
    <button class="b s o" data-act="editType" data-id="${t.id}">Editar</button></div>`).join('')}
    <button class="b s" style="margin-top:8px" data-act="editType">+ Novo tipo</button></div>
    <div class="card"><h2>Mensagem de confirmação (WhatsApp)</h2>
    <p class="mut">Variáveis: {nome} {data} {dia} {hora} {tipo} {clinica}</p>
    <textarea data-act="cfg" data-k="msgConfirma" style="min-height:120px">${esc(s.msgConfirma)}</textarea></div>
    <div class="card"><h2>Segurança</h2>${lockCfg() ? `
    <label>Bloquear ao voltar para o app após</label><select data-act="lockMin">${[[0, 'Imediatamente'], [1, '1 minuto'], [5, '5 minutos'], [15, '15 minutos']].map(([m, t]) => `<option value="${m}" ${lockCfg().min === m ? 'selected' : ''}>${t}</option>`).join('')}</select>
    <div class="row" style="margin-top:8px"><button class="b s" data-act="lockNow">🔒 Bloquear agora</button><button class="b s o" data-act="pinChange">Alterar PIN</button><button class="b s r" data-act="pinRemove">Remover PIN</button></div>`
    : '<p class="mut" style="margin-bottom:8px">Sem PIN: qualquer pessoa com o celular desbloqueado abre os dados.</p><button class="b s" data-act="pinCreate">Definir PIN</button>'}</div>
    <div class="card"><h2>Aplicativo</h2><div class="row sp"><span>Versão <b>${APP_VERSION}</b></span>
    <button class="b s o" data-act="checkUpdate">Verificar atualização</button></div></div>
    <div class="card"><h2>Backup</h2><p class="mut" style="margin-bottom:8px">Os dados ficam só neste aparelho. Faça backup com frequência.</p>
    <div class="row"><button class="b s" data-act="export">⬇ Exportar</button><label class="b s o" style="margin:0">⬆ Importar<input type="file" accept=".json" data-act="import" hidden></label></div></div>`;
}
function editType(id) {
  const t = id ? type(id) : {};
  modal(id ? 'Editar tipo' : 'Novo tipo', `<label>Nome</label><input name="nome" required value="${esc(t.nome || '')}">
    <div class="grid2"><div><label>Duração (min)</label><input type="number" name="duracao" min="5" value="${t.duracao || 30}"></div><div><label>Preço (R$)</label><input type="number" step="0.01" name="preco" value="${t.preco ?? 0}"></div></div>
    <label>Sugerir retorno após (dias, 0 = não)</label><input type="number" name="retornoDias" min="0" value="${t.retornoDias || 0}">`, d => {
    const v = { nome: d.nome, duracao: +d.duracao, preco: +d.preco, retornoDias: +d.retornoDias };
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
  cancelAppt: el => { if (confirm('Cancelar esta consulta?')) { S.appts.find(x => x.id === el.dataset.id).status = 'cancelada'; save(); dlg.close(); render(); } },
  setSt: el => { S.appts.find(x => x.id === el.dataset.id).status = el.dataset.st; save(); render(); },
  finish: el => finish(el.dataset.id),
  wa: el => sendWA(el.dataset.id),
  receive: el => receive(el.dataset.id),
  quickPatient: () => { const keep = Object.fromEntries(new FormData($('#mf'))); editPatient(null, id => newAppt({ ...keep, patientId: id })); },
  search: el => { q = el.value; render(); },
  newPatient: () => editPatient(),
  patient: el => patientCard(el.dataset.id),
  editPatient: el => editPatient(el.dataset.id),
  delPatient: el => { if (confirm('Excluir paciente e todas as suas consultas?')) { const id = el.dataset.id; S.patients = S.patients.filter(p => p.id !== id); S.appts = S.appts.filter(a => a.patientId !== id); save(); dlg.close(); render(); } },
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
  pinCreate: () => pinForm(false, true, 'Definir PIN', d => setPin(d.pin, 1)),
  pinChange: () => pinForm(true, true, 'Alterar PIN', d => setPin(d.pin, lockCfg().min)),
  pinRemove: () => pinForm(true, false, 'Remover PIN', () => localStorage.removeItem(LOCK_KEY)),
  checkUpdate: () => checkUpdate(true),
  applyUpdate: () => applyUpdate(),
  export: () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(S)], { type: 'application/json' })); a.download = `backup-agenda-${today()}.json`; a.click(); },
  import: el => { const f = el.files[0]; if (!f) return; f.text().then(t => { try { const d = JSON.parse(t); if (!d.patients || !d.appts) throw 0; if (confirm('Substituir TODOS os dados atuais pelo backup?')) { S = { ...structuredClone(DEF), ...d }; save(); render(); toast('Backup restaurado'); } } catch { toast('Arquivo inválido'); } }); }
};
document.addEventListener('click', e => { const el = e.target.closest('[data-act]'); if (!el || el.matches('input,textarea,select')) return; ACT[el.dataset.act]?.(el); });
document.addEventListener('change', e => { const el = e.target.closest('[data-act]'); if (el && el.matches('input,textarea,select') && el.dataset.act !== 'search' && el.dataset.act !== 'cfg') ACT[el.dataset.act]?.(el); });
document.addEventListener('input', e => { const el = e.target.closest('[data-act]'); if (el && (el.dataset.act === 'search' || el.dataset.act === 'cfg')) ACT[el.dataset.act](el); });

/* ===== Bloqueio por PIN ===== */
const LOCK_KEY = 'agendaClinica.lock', LOCK_SKIP = 'agendaClinica.lockSkip', LOCK_FAIL = 'agendaClinica.lockFail';
const lockCfg = () => { try { return JSON.parse(localStorage.getItem(LOCK_KEY)); } catch { return null; } };
async function hashPin(pin, salt) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + pin));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
async function setPin(pin, min) {
  const salt = uid() + uid();
  localStorage.setItem(LOCK_KEY, JSON.stringify({ salt, hash: await hashPin(pin, salt), min }));
  localStorage.removeItem(LOCK_FAIL);
}
async function checkPin(pin) { const c = lockCfg(); return !!c && await hashPin(pin, c.salt) === c.hash; }
const validPin = p => /^\d{4,8}$/.test(p);

function showLock(mode) {
  if (dlg.open) dlg.close();
  const L = $('#lock'), create = mode === 'create';
  L.hidden = false;
  L.innerHTML = `<div class="lockbox"><img src="icon-192.png" width="72" height="72" alt="">
    <h2>${create ? 'Crie um PIN de acesso' : esc(S.settings.clinica)}</h2>
    <p class="mut">${create ? 'De 4 a 8 números. Protege os dados dos pacientes neste aparelho.' : 'Digite seu PIN para entrar'}</p>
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
      await setPin(pin, 1); L.hidden = true; render(); toast('PIN criado'); return;
    }
    const fail = JSON.parse(localStorage.getItem(LOCK_FAIL) || '{"n":0,"until":0}');
    if (Date.now() < fail.until) return msg(`Muitas tentativas. Aguarde ${Math.ceil((fail.until - Date.now()) / 1000)}s`);
    if (await checkPin(pin)) { localStorage.removeItem(LOCK_FAIL); L.hidden = true; L.innerHTML = ''; render(); return; }
    fail.n++; if (fail.n % 5 === 0) fail.until = Date.now() + 30000;
    localStorage.setItem(LOCK_FAIL, JSON.stringify(fail)); f.pin.value = '';
    msg(fail.until > Date.now() ? 'Muitas tentativas. Aguarde 30s' : 'PIN incorreto');
  };
  $('#lskip')?.addEventListener('click', () => { localStorage.setItem(LOCK_SKIP, '1'); L.hidden = true; L.innerHTML = ''; });
  $('#lforgot')?.addEventListener('click', () => {
    if (confirm('O PIN não pode ser recuperado. Para entrar de novo é preciso APAGAR todos os dados deste aparelho (pacientes, agenda e caixa). Só faça isso se tiver um backup para restaurar. Apagar tudo?')) { localStorage.clear(); location.reload(); }
  });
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
      if (withOld && !await checkPin(d.old)) return toast('PIN atual incorreto');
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
if (!getLic()) showLicense(boot); else { boot(); verifyLicense(); }
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
