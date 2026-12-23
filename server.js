// Controle das parcelas do carro. "/" é público (só leitura); "/admin" pede senha e permite marcar pagamentos.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const aqui = import.meta.dirname;
const SENHA = process.env.SENHA_ADMIN || '';
const noRailway = !!(process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_ENVIRONMENT);
const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const PASTA = process.env.PASTA_DADOS || volume || path.join(aqui, 'dados');
// Sem volume no Railway, os dados sumiriam a cada publicação: melhor recusar do que perder pagamento marcado.
const semVolume = noRailway && !volume;
fs.mkdirSync(PASTA, { recursive: true });
const ARQ = path.join(PASTA, 'parcelas.json');
const ARQ_CHAVE = path.join(PASTA, 'chave');

const gravar = (arq, txt) => { fs.writeFileSync(arq + '.tmp', txt, { mode: 0o600 }); fs.renameSync(arq + '.tmp', arq); };
if (!fs.existsSync(ARQ_CHAVE)) gravar(ARQ_CHAVE, crypto.randomBytes(32).toString('hex'));
const CHAVE = fs.readFileSync(ARQ_CHAVE, 'utf8') + SENHA;

// Pagamento salvo não pode ser desfeito nem alterado. Só para corrigir erro ou apagar testes: LIBERAR_CORRECAO=sim.
const CORRECAO = process.env.LIBERAR_CORRECAO === 'sim';
// Atraso: multa de 2% uma vez (R$ 50) e juros de 1% ao mês (R$ 25), contados por dia.
// Até 2 dias de atraso não cobra nada; do 3º em diante, conta desde o vencimento.
// descMes: desconto em reais por mês adiantado, em cada parcela (1,2% de R$ 2.500).
const FIXO = { entrada: 10000, parcela: 2500, n: 18, descMes: 30, multa: 50, jurosMes: 25, tolerancia: 2, limite: 30 };
const hojeBR = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
// vencimento e meses: a mesma conta existe em pagina.html; mude nos dois lugares.
const vence = (inicio, k) => {
  if (!inicio || !ehParcela(String(k))) return '';
  const [a, m, d] = inicio.split('-').map(Number), i = Number(k), dt = new Date(Date.UTC(a, m - 2 + i, 1));
  const ult = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(d, ult));
  return dt.toISOString().slice(0, 10);
};
const meses = (de, ate) => { // meses completos entre duas datas
  const [a, m, d] = de.split('-').map(Number), [x, y, z] = ate.split('-').map(Number);
  const fimDoMes = z === new Date(x, y, 0).getDate();
  return (x - a) * 12 + (y - m) - (z < d && !fimDoMes ? 1 : 0);
};
// Mesma conta em pagina.html.
function atraso(inicio, k, data) {
  const v = vence(inicio, k);
  if (!v || data <= v) return 0;
  const dias = Math.round((Date.parse(data) - Date.parse(v)) / 864e5);
  if (dias <= FIXO.tolerancia) return 0;
  return Math.round((FIXO.multa + FIXO.jurosMes / 30 * dias) * 100) / 100;
}
const abertas = (d) => Array.from({ length: FIXO.n }, (_, i) => i + 1).filter((i) => !d.estado.pagos[i] && !(d.envios[i] && !d.envios[i].recusado));
// Antecipar é quitar as últimas: a parcela só conta se todas as abertas depois dela estiverem no mesmo pagamento.
const ehUltima = (d, k, ks) => ehParcela(k) && abertas(d).every((j) => j <= Number(k) || ks.includes(String(j)));
// Atraso de mais de 30 dias em qualquer parcela: volta para a dívida o desconto das que foram antecipadas
// antes disso e ainda não teriam vencido. Só vale para antecipação feita com o aviso na tela (perde: true).
const dif = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
function perdidas(d) {
  const quebras = [];
  for (let i = 1; i <= FIXO.n; i++) {
    const v = vence(d.estado.inicio, i), e = d.envios[i];
    if (!v || dif(v, d.estado.pagos[i] || (e && !e.recusado ? e.data : hojeBR())) <= FIXO.limite) continue;
    quebras.push(new Date(Date.parse(v) + (FIXO.limite + 1) * 864e5).toISOString().slice(0, 10));
  }
  return Object.keys(d.estado.descontos).filter((k) => d.envios[k]?.perde && quebras.some((b) => d.estado.pagos[k] < b && vence(d.estado.inicio, k) >= b));
}
const emAberto = (d, k) => !d.estado.pagos[k] && !(d.envios[k] && !d.envios[k].recusado);
const valorDe = (d, k) => (k === 'e' ? FIXO.entrada : k[0] === 'd' ? d.estado.descontos[k.slice(1)] : FIXO.parcela);
function desconto(d, k, data) {
  const v = vence(d.estado.inicio, k);
  if (!v) return 0;
  // Com parcela vencida ou desconto perdido em aberto, não há desconto.
  if (perdidas(d).some((x) => emAberto(d, 'd' + x))) return 0;
  for (let i = 1; i <= FIXO.n; i++) {
    const e = d.envios[i];
    if (!d.estado.pagos[i] && !(e && !e.recusado) && vence(d.estado.inicio, i) < hojeBR()) return 0;
  }
  return Math.min(FIXO.n, Math.max(0, meses(data, v))) * FIXO.descMes;
}
const VAZIO = { rev: 0, estado: { carro: '', nome: '', pix: '', pixNome: '', inicio: '', entrega: '', pagos: {}, descontos: {}, encargos: {} }, envios: {} };
// envios: pagamentos avisados pela compradora, por parcela: Pix { arq, tipo, data }, em espécie { especie: true, grupo, data }
// ou { recusado: true }. Parcelas pagas juntas têm o mesmo arq ou grupo.
const grupoDe = (v) => v.grupo || v.arq;
const ler = () => {
  const d = fs.existsSync(ARQ) ? JSON.parse(fs.readFileSync(ARQ, 'utf8')) : {};
  return { rev: d.rev || 0, estado: { ...VAZIO.estado, ...d.estado }, envios: d.envios || {} };
};
const PASTA_COMP = path.join(PASTA, 'comprovantes');
fs.mkdirSync(PASTA_COMP, { recursive: true });
// Chaves: 'e' (entrada), '1' a '18' (parcelas) e 'd1' a 'd18' (desconto perdido daquela parcela).
const ehParcela = (k) => /^[1-9]\d?$/.test(k) && Number(k) <= FIXO.n;
const chaveOk = (k) => k === 'e' || ehParcela(k.replace(/^d/, ''));
const LIMITE = 10 * 1024 * 1024;
// O tipo vem do conteúdo do arquivo, não do que o navegador diz.
function tipoArquivo(b) {
  if (b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return ['image/jpeg', 'jpg'];
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ['image/png', 'png'];
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return ['image/webp', 'webp'];
  if (b.toString('latin1', 0, 5) === '%PDF-') return ['application/pdf', 'pdf'];
  return null;
}

const pagina = fs.readFileSync(path.join(aqui, 'pagina.html'), 'utf8');
const entrar = fs.readFileSync(path.join(aqui, 'entrar.html'), 'utf8');

const hmac = (t) => crypto.createHmac('sha256', CHAVE).update(t).digest('hex');
const igual = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());
const DIAS = 30;
function logado(req) {
  const [exp, ass] = (/(?:^|; )sessao=([^;]+)/.exec(req.headers.cookie || '')?.[1] || '').split('.');
  return !!SENHA && !!ass && Number(exp) > Date.now() && igual(ass, hmac(exp));
}

const dataOk = (d) => typeof d === 'string' && /^20\d\d-\d\d-\d\d$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
function validar(e) {
  if (!e || typeof e !== 'object' || !e.pagos || typeof e.pagos !== 'object') return null;
  if (typeof e.carro !== 'string' || typeof e.nome !== 'string' || e.carro.length > 50 || e.nome.length > 50) return null;
  const pix = e.pix ?? '', pixNome = e.pixNome ?? '';
  if (typeof pix !== 'string' || typeof pixNome !== 'string' || pix.length > 80 || pixNome.length > 60) return null;
  if (e.inicio !== '' && !dataOk(e.inicio)) return null;
  if (e.entrega !== '' && !dataOk(e.entrega)) return null;
  const pagos = {};
  for (const [k, d] of Object.entries(e.pagos)) {
    if (!chaveOk(k) || !dataOk(d)) return null;
    pagos[k] = d;
  }
  const descontos = {};
  for (const [k, v] of Object.entries(e.descontos || {})) {
    if (!pagos[k] || !Number.isInteger(v) || v <= 0 || v >= FIXO.parcela) return null;
    descontos[k] = v;
  }
  const encargos = {};
  for (const [k, v] of Object.entries(e.encargos || {})) {
    if (!pagos[k] || typeof v !== 'number' || !(v > 0)) return null;
    encargos[k] = v;
  }
  return { carro: e.carro, nome: e.nome, pix: pix.trim(), pixNome: pixNome.trim(), inicio: e.inicio, entrega: e.entrega, pagos, descontos, encargos };
}

// Trava de tentativas de senha: 8 erros por endereço a cada 15 minutos.
const erros = new Map();
const JANELA = 15 * 60e3;
// Envio de comprovantes: 30 por endereço a cada 15 minutos.
const envios15 = new Map();
setInterval(() => { for (const m of [erros, envios15]) for (const [ip, e] of m) if (e.ate < Date.now()) m.delete(ip); }, JANELA).unref();

async function corpo(req) {
  if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new Error('tipo');
  let t = '';
  for await (const c of req) { t += c; if (t.length > 20000) throw new Error('grande'); }
  return JSON.parse(t) || {};
}

const servidor = http.createServer(async (req, res) => {
  const resp = (cod, tipo, txt, extra = {}) => res.writeHead(cod, {
    'Content-Type': tipo + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', ...extra }).end(txt);
  const json = (cod, o, extra) => resp(cod, 'application/json', JSON.stringify(o), extra);
  const mostrar = (dono) => {
    const { rev, estado, envios: todos } = ler();
    // Na página pública vai só a situação de cada envio, nunca o arquivo.
    const envios = Object.fromEntries(Object.entries(todos).map(([k, v]) => [k, v.recusado ? { recusado: true } : { data: v.data, desc: v.desc || 0, enc: v.enc || 0, perde: !!v.perde, especie: !!v.especie, ...(dono && { grupo: grupoDe(v) }) }]));
    const dados = JSON.stringify({ rev, dono, correcao: CORRECAO, envios, estado: { ...FIXO, ...estado } }).replace(/</g, '\\u003c');
    resp(200, 'text/html', pagina.replace('__DADOS__', () => dados));
  };
  try {
    const url = new URL(req.url, 'http://x');
    const rota = req.method + ' ' + url.pathname;
    const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress);
    if (rota === 'GET /') return mostrar(false);
    if (rota === 'GET /saude') return json(200, { ok: true });
    if (rota === 'GET /admin') return logado(req) ? mostrar(true) : resp(200, 'text/html', entrar);
    if (rota === 'POST /api/entrar') {
      if (SENHA.length < 8) return json(503, { erro: 'Falta definir a senha (SENHA_ADMIN, com 8 letras ou mais) no Railway.' });
      let e = erros.get(ip);
      if (!e || e.ate < Date.now()) e = { n: 0, ate: Date.now() + JANELA };
      if (e.n >= 8) return json(429, { erro: 'Muitas tentativas. Espere 15 minutos.' });
      const { senha } = await corpo(req);
      if (typeof senha !== 'string' || !igual(senha, SENHA)) { e.n++; erros.set(ip, e); return json(401, { erro: 'Senha errada.' }); }
      erros.delete(ip);
      const exp = String(Date.now() + DIAS * 864e5);
      return json(200, { ok: true }, { 'Set-Cookie': `sessao=${exp}.${hmac(exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DIAS * 86400}${noRailway ? '; Secure' : ''}` });
    }
    if (rota === 'POST /api/salvar') {
      if (!logado(req)) return json(401, { erro: 'Entre de novo.' });
      if (semVolume) return json(503, { erro: 'Não salvou: falta criar o volume no Railway, onde os dados ficam guardados.' });
      const c = await corpo(req), estado = validar(c.estado), { rev, envios, estado: antes } = ler();
      if (!estado) return json(400, { erro: 'Não salvou: confira as datas preenchidas.' });
      if (c.rev !== rev) return json(409, { erro: 'Página desatualizada.' });
      if (!CORRECAO && Object.entries(antes.pagos).some(([k, d]) => estado.pagos[k] !== d || (estado.descontos[k] || 0) !== (antes.descontos[k] || 0) || (estado.encargos[k] || 0) !== (antes.encargos[k] || 0))) return json(403, { erro: 'Pagamento confirmado não pode ser desfeito nem alterado.' });
      const lost = perdidas({ estado, envios });
      if (Object.keys(estado.pagos).some((k) => k[0] === 'd' && !antes.pagos[k] && !lost.includes(k.slice(1)))) return json(400, { erro: 'Desconto perdido não confere. Recarregue a página.' });
      if (Object.entries(estado.encargos).some(([k, v]) => v !== antes.encargos[k] && v !== envios[k]?.enc)) return json(400, { erro: 'A multa não confere. Recarregue a página.' });
      // Desconto só entra se for o que foi calculado no envio do comprovante.
      if (Object.entries(estado.descontos).some(([k, v]) => v !== antes.descontos[k] && v !== envios[k]?.desc)) return json(400, { erro: 'O desconto não confere. Recarregue a página.' });
      gravar(ARQ, JSON.stringify({ rev: rev + 1, estado, envios }));
      return json(200, { ok: true });
    }
    // Começar do zero: só com LIBERAR_CORRECAO=sim. O que havia fica guardado em antes-<data>, no volume.
    if (rota === 'POST /api/zerar') {
      if (!logado(req)) return json(401, { erro: 'Entre de novo.' });
      if (!CORRECAO) return json(403, { erro: 'Ligue LIBERAR_CORRECAO no Railway para zerar.' });
      const c = await corpo(req), d = ler();
      if (c.rev !== d.rev) return json(409, { erro: 'A página mudou. Recarregue e tente de novo.' });
      const copia = path.join(PASTA, 'antes-' + new Date().toISOString().replace(/[:.]/g, '-'));
      fs.mkdirSync(copia);
      if (fs.existsSync(ARQ)) fs.copyFileSync(ARQ, path.join(copia, 'parcelas.json'));
      gravar(ARQ, JSON.stringify({ ...VAZIO, estado: { ...VAZIO.estado, pix: d.estado.pix, pixNome: d.estado.pixNome }, rev: d.rev + 1 }));
      fs.renameSync(PASTA_COMP, path.join(copia, 'comprovantes'));
      fs.mkdirSync(PASTA_COMP);
      return json(200, { ok: true });
    }
    const [, acao, k] = /^\/(api\/comprovante|api\/recusar|admin\/comprovante)\/([\w-]+)$/.exec(url.pathname) || [];
    const ks = (k || '').split('-');
    if (acao && (!ks.every(chaveOk) || new Set(ks).size !== ks.length || (ks.length > 1 && acao !== 'api/comprovante'))) return json(404, { erro: 'Parcela não encontrada.' });
    // Compradora manda o comprovante. Só vira pagamento quando o dono confirma.
    if (acao === 'api/comprovante' && req.method === 'POST') {
      if (semVolume) return json(503, { erro: 'O envio ainda não está disponível.' });
      let u = envios15.get(ip);
      if (!u || u.ate < Date.now()) u = { n: 0, ate: Date.now() + JANELA };
      if (u.n >= 30) return json(429, { erro: 'Muitos envios. Espere 15 minutos.' });
      u.n++; envios15.set(ip, u);
      const data = url.searchParams.get('data'), especie = url.searchParams.get('forma') === 'especie';
      if (!dataOk(data) || Date.parse(data) > Date.now() + 864e5) return json(400, { erro: 'Confira a data do pagamento.' });
      const livre = (d) => ks.every((k) => !d.estado.pagos[k] && !(d.envios[k] && !d.envios[k].recusado));
      const ocupada = () => json(409, { erro: 'Parcela já paga ou em conferência. Recarregue a página.' });
      if (!livre(ler())) return ocupada();
      if (Number(req.headers['content-length']) > LIMITE) return json(413, { erro: 'Arquivo muito grande. O limite é 10 MB.' }, { Connection: 'close' });
      const partes = []; let tam = 0;
      for await (const c of req) {
        tam += c.length;
        if (tam > LIMITE) return json(413, { erro: 'Arquivo muito grande. O limite é 10 MB.' }, { Connection: 'close' });
        partes.push(c);
      }
      const buf = Buffer.concat(partes), tipo = especie ? null : tipoArquivo(buf);
      if (!tipo && !especie) return json(400, { erro: 'Envie uma foto (JPG, PNG) ou um PDF.' });
      const d = ler();
      if (!livre(d)) return ocupada();
      // O valor vem da conta do servidor; "total" é o que a página mostrou para ela pagar.
      const total = url.searchParams.get('total');
      if (ks.some((k) => k[0] === 'd' && !perdidas(d).includes(k.slice(1)))) return json(409, { erro: 'Não há desconto perdido para pagar. Recarregue a página.' });
      const descs = ks.map((k) => (!ehUltima(d, k, ks) ? 0 : desconto(d, k, data)));
      const encs = ks.map((k) => atraso(d.estado.inicio, k, data));
      const devido = ks.reduce((t, k, i) => t + valorDe(d, k) - descs[i] + encs[i], 0);
      if (total === null || Math.abs(Number(total) - devido) > 0.004 || Number.isNaN(Number(total))) return json(409, { erro: 'O valor mudou. Recarregue a página e confira antes de enviar.' });
      const fora = ks.find((k) => ehParcela(k) && Number(k) !== abertas(d)[0] && !ehUltima(d, k, ks));
      if (fora) return json(409, { erro: `Pague primeiro a parcela ${abertas(d)[0]}. A antecipação vale só para as últimas parcelas.` });
      const id = `${ks[0]}-${crypto.randomBytes(8).toString('hex')}`;
      const origem = especie ? { especie: true, grupo: id } : { arq: `${id}.${tipo[1]}`, tipo: tipo[0] };
      if (!especie) fs.writeFileSync(path.join(PASTA_COMP, origem.arq), buf, { mode: 0o600 });
      ks.forEach((k, i) => { d.envios[k] = { ...origem, data, ...(descs[i] && { desc: descs[i], perde: true }), ...(encs[i] && { enc: encs[i] }) }; });
      gravar(ARQ, JSON.stringify(d));
      return json(200, { ok: true });
    }
    if (acao === 'api/recusar' && req.method === 'POST') {
      if (!logado(req)) return json(401, { erro: 'Entre de novo.' });
      await corpo(req);
      const d = ler(), v = d.envios[k];
      if (!v || v.recusado || d.estado.pagos[k]) return json(409, { erro: 'Recarregue a página: este pagamento mudou.' });
      // Um comprovante pode valer para várias parcelas: recusa todas as que ainda não foram pagas.
      const grupo = Object.keys(d.envios).filter((x) => !d.envios[x].recusado && grupoDe(d.envios[x]) === grupoDe(v) && !d.estado.pagos[x]);
      for (const x of grupo) d.envios[x] = { recusado: true };
      gravar(ARQ, JSON.stringify(d));
      if (v.arq && !Object.values(d.envios).some((x) => x.arq === v.arq)) fs.rmSync(path.join(PASTA_COMP, v.arq), { force: true });
      return json(200, { ok: true, grupo });
    }
    if (acao === 'admin/comprovante' && req.method === 'GET') {
      if (!logado(req)) return resp(401, 'text/plain', 'Entre em /admin primeiro.');
      const v = ler().envios[k];
      if (!v?.arq) return resp(404, 'text/plain', 'Comprovante não encontrado.');
      const onde = v.tipo === 'application/pdf' ? 'attachment' : 'inline';
      return res.writeHead(200, { 'Content-Type': v.tipo, 'Content-Disposition': `${onde}; filename="comprovante-${v.arq}"`,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'" })
        .end(fs.readFileSync(path.join(PASTA_COMP, v.arq)));
    }
    resp(404, 'text/plain', 'Página não encontrada');
  } catch (e) {
    if (e instanceof SyntaxError || ['tipo', 'grande'].includes(e.message)) return json(400, { erro: 'Pedido inválido.' });
    console.error(e);
    if (!res.headersSent) json(500, { erro: 'Erro no servidor. Tente de novo.' });
  }
});
servidor.listen(process.env.PORT || 3000, () => console.log('No ar. Dados em', PASTA));
