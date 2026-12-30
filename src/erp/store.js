// ============================================================
// STORE — núcleo de domínio integrado (Service Layer)
// Um único hook concentra estado + regras de negócio.
// É aqui que os módulos "conversam": um pedido gera ordem de
// produção, a produção consome insumos, a entrega vira caixa,
// o caixa alimenta o DRE, o cliente ganha cashback. Tudo em cascata.
// ============================================================
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as seed from "./seed";
import { uid } from "./format";
import { cloudEnabled } from "../cloud/config";
import { sessaoAtual, aoMudarAuth, entrar, criarConta, sair } from "../cloud/auth";
import { puxarEstado, gravarEstado } from "../cloud/sync";
import { enviarPedidoOnline, puxarPedidosOnline, marcarPedidosProcessados } from "../cloud/pedidos";
import { gravarPublico, puxarPublico } from "../cloud/publico";
import { planejar as planejarImport } from "./importador";

const clone = (o) => JSON.parse(JSON.stringify(o));
const LS_KEY = "pudimerp_state_v5";

// Desconto por combinação: a partir de PROMO_MIN unidades NO TOTAL da venda
// (misturando qualquer produto), cada item elegível sai pelo seu preço
// promocional (produto.promoUnit). Ex.: 1 tradicional (R$10) + 1 sabor (R$15) = R$25.
export const PROMO_MIN = 2;
export const precoUnit = (p) => (p ? (p.promo && p.promo > 0 ? p.promo : p.preco) : 0);

// Precifica a venda inteira de uma vez, aplicando o desconto por combinação.
// Retorna { total, promo, totalUn, linhas:[{id, qtd, unit, cheio, subtotal}] }.
export function precificarVenda(itens, produtos) {
  const lista = itens || [];
  const totalUn = lista.reduce((s, it) => s + (Number(it.qtd) || 0), 0);
  const promo = totalUn >= PROMO_MIN;
  let total = 0;
  const linhas = lista.map((it) => {
    const p = (produtos || []).find((x) => x.id === it.id);
    const cheio = precoUnit(p);
    const unit = promo && p && p.promoUnit != null ? p.promoUnit : cheio;
    const subtotal = +(unit * (Number(it.qtd) || 0)).toFixed(2);
    total += subtotal;
    return { id: it.id, qtd: it.qtd, unit, cheio, subtotal };
  });
  return { total: +total.toFixed(2), promo, totalUn, linhas };
}

// Atalho: total da venda com o desconto por combinação aplicado.
export const totalVenda = (itens, produtos) => precificarVenda(itens, produtos).total;

// Preço de UMA linha isolada (usado em exibições por item). Aplica o preço
// promocional quando aquele item, sozinho, já atinge o mínimo de unidades.
export const precoLinha = (p, qtd) => {
  if (!p) return 0;
  const q = Number(qtd) || 0;
  const unit = q >= PROMO_MIN && p.promoUnit != null ? p.promoUnit : precoUnit(p);
  return +(unit * q).toFixed(2);
};

function carregar() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) return JSON.parse(raw);
  } catch (_) {}
  return {
    insumos: clone(seed.insumos),
    produtos: clone(seed.produtos),
    clientes: clone(seed.clientes),
    fornecedores: clone(seed.fornecedores),
    pedidos: clone(seed.pedidos),
    ordens: clone(seed.ordens),
    financeiro: clone(seed.financeiro),
    entregadores: clone(seed.entregadores),
    feed: [
      "Sistema iniciado — trilha de eventos de domínio ativa",
      "IA: produção sugerida para amanhã recalculada",
    ],
  };
}

// Realinha o catálogo (produtos e insumos) com o código, PRESERVANDO
// estoque e todas as transações (vendas, clientes, financeiro). É usado
// tanto no login (automático) quanto no botão "Atualizar custos".
function aplicarCatalogo(d) {
  if (!d || !Array.isArray(d.insumos) || !Array.isArray(d.produtos)) return d;
  seed.insumos.forEach((si) => {
    const ex = d.insumos.find((i) => i.id === si.id);
    if (ex) {
      // Insumos existentes: respeita as edições do dono (custo, nome, un, min/max
      // e estoque). Só preenche o que estiver faltando — não sobrescreve.
      if (ex.nome == null) ex.nome = si.nome;
      if (ex.cat == null) ex.cat = si.cat;
      if (ex.un == null) ex.un = si.un;
      if (ex.custo == null) ex.custo = si.custo;
      if (ex.min == null) ex.min = si.min;
      if (ex.max == null) ex.max = si.max;
    } else {
      d.insumos.push({ ...si });
    }
  });
  seed.produtos.forEach((sp) => {
    const p = d.produtos.find((x) => x.id === sp.id);
    if (p) {
      // Respeita as edições do dono no catálogo — só preenche campos faltando;
      // não sobrescreve nome/preço/ficha que ele ajustou no painel.
      ["nome", "sabor", "porte", "cat", "tamanho", "emoji", "grad", "sku", "preco", "tempo", "rendimento", "validade"].forEach((kk) => { if (p[kk] == null) p[kk] = sp[kk]; });
      if (!Array.isArray(p.ficha) || p.ficha.length === 0) p.ficha = sp.ficha.map((f) => ({ ...f }));
    } else {
      d.produtos.push({ ...clone(sp), estoque: 0 });
    }
  });
  return d;
}

export function useERP() {
  const [db, setDb] = useState(carregar);
  const [theme, setTheme] = useState(
    () => localStorage.getItem("pudimerp_theme") || "light"
  );

  // ---------- ESTADO DA NUVEM ----------
  const [session, setSession] = useState(null);
  const [cloudStatus, setCloudStatus] = useState({
    syncing: false, lastSync: null, error: null, ready: !cloudEnabled,
  });
  const dbRef = useRef(db);
  const loggedInRef = useRef(false);
  const pushTimer = useRef(null);
  const absorbRef = useRef(null);
  const absorvendoRef = useRef(false);   // evita duas absorções ao mesmo tempo
  const naoEnviadoRef = useRef(null);    // estado local ainda não confirmado na nuvem
  useEffect(() => { dbRef.current = db; }, [db]);

  const writeLocal = useCallback((next) => {
    try { localStorage.setItem(LS_KEY, JSON.stringify(next)); } catch (_) {}
  }, []);

  // Envia o estado para a nuvem (com atraso, agrupando gravações seguidas).
  const schedulePush = useCallback((next) => {
    if (!cloudEnabled || !loggedInRef.current) return;
    naoEnviadoRef.current = next;
    if (pushTimer.current) clearTimeout(pushTimer.current);
    pushTimer.current = setTimeout(async () => {
      setCloudStatus((s) => ({ ...s, syncing: true }));
      const r = await gravarEstado(next);
      if (r.ok && naoEnviadoRef.current === next) naoEnviadoRef.current = null;
      // espelho público do estoque/preço para a loja do cliente refletir o painel
      gravarPublico(next.produtos).catch(() => {});
      setCloudStatus((s) => ({
        ...s, syncing: false,
        lastSync: r.ok ? Date.now() : s.lastSync,
        error: r.ok ? null : r.erro,
      }));
    }, 800);
  }, []);

  const persist = useCallback((next) => {
    setDb(next);
    writeLocal(next);
    schedulePush(next);
  }, [writeLocal, schedulePush]);

  // Ao logar: puxa o estado da nuvem (fonte da verdade). Se a nuvem
  // ainda estiver vazia, semeia com o estado local atual.
  const aplicarSessao = useCallback(async (s) => {
    setSession(s);
    const logado = !!(s && s.user && s.user.id);
    loggedInRef.current = logado;
    if (!logado) {
      // Cliente anônimo: puxa o espelho público (estoque/preço ao vivo) e reflete
      // na vitrine, sem acessar dados privados.
      try {
        const { data } = await puxarPublico();
        if (data && Array.isArray(data.produtos)) {
          const next = clone(dbRef.current);
          data.produtos.forEach((sp) => {
            const p = next.produtos.find((x) => x.id === sp.id);
            if (p) {
              if (sp.estoque != null) p.estoque = sp.estoque;
              if (sp.preco != null) p.preco = sp.preco;
              if (sp.promo !== undefined) p.promo = sp.promo;
              if (sp.promoUnit !== undefined) p.promoUnit = sp.promoUnit;
            }
          });
          setDb(next); dbRef.current = next; writeLocal(next);
        }
      } catch (_) {}
      setCloudStatus((cs) => ({ ...cs, ready: true }));
      return;
    }
    setCloudStatus((cs) => ({ ...cs, syncing: true, error: null }));
    const { data, erro } = await puxarEstado();
    if (erro) { setCloudStatus({ syncing: false, lastSync: null, error: erro, ready: true }); return; }
    if (data) {
      // realinha o catálogo do código sobre os dados da nuvem (preserva
      // estoque e transações) — assim mudanças de produto aparecem sozinhas
      const rec = aplicarCatalogo(clone(data));
      setDb(rec);
      dbRef.current = rec;
      writeLocal(rec);
      setCloudStatus({ syncing: false, lastSync: Date.now(), error: null, ready: true });
      // publica o espelho de estoque para a loja do cliente + absorve pedidos online
      gravarPublico(rec.produtos).catch(() => {});
      if (absorbRef.current) absorbRef.current().catch(() => {});
    } else {
      const r = await gravarEstado(dbRef.current);
      gravarPublico(dbRef.current.produtos).catch(() => {});
      setCloudStatus({ syncing: false, lastSync: r.ok ? Date.now() : null, error: r.ok ? null : r.erro, ready: true });
    }
  }, [writeLocal]);

  useEffect(() => {
    if (!cloudEnabled) return;
    let cancel = false;
    sessaoAtual().then((s) => { if (!cancel) aplicarSessao(s); });
    const unsub = aoMudarAuth((s) => { if (!cancel) aplicarSessao(s); });
    return () => { cancel = true; unsub(); };
  }, [aplicarSessao]);

  // Enquanto o dono está logado, verifica novos pedidos da loja a cada 40s.
  const logadoAgora = !!(session && session.user && session.user.id);
  useEffect(() => {
    if (!cloudEnabled || !logadoAgora) return;
    const t = setInterval(() => { if (absorbRef.current) absorbRef.current().catch(() => {}); }, 40000);
    const onFocus = () => { if (absorbRef.current) absorbRef.current().catch(() => {}); };
    window.addEventListener("focus", onFocus);
    return () => { clearInterval(t); window.removeEventListener("focus", onFocus); };
  }, [logadoAgora]);

  const cloud = {
    enabled: cloudEnabled,
    ready: cloudStatus.ready,
    syncing: cloudStatus.syncing,
    lastSync: cloudStatus.lastSync,
    error: cloudStatus.error,
    session,
    user: (session && session.user) || null,
    email: (session && session.user && session.user.email) || null,
    entrar,
    criarConta,
    sair: async () => { await sair(); },
  };

  // Nome de quem está logado (para marcar "lançado por" em cada registro).
  const NOMES_USUARIO = { "fael.ph2011@gmail.com": "Raphael" };
  const usuarioAtual = () => {
    const email = (session && session.user && session.user.email) || "";
    if (!email) return "PIN";
    return NOMES_USUARIO[email.toLowerCase()] || email.split("@")[0];
  };

  const toggleTheme = useCallback(() => {
    setTheme((t) => {
      const n = t === "dark" ? "light" : "dark";
      localStorage.setItem("pudimerp_theme", n);
      return n;
    });
  }, []);

  const resetar = useCallback(() => {
    localStorage.removeItem(LS_KEY);
    const fresh = carregar();
    setDb(fresh);
    writeLocal(fresh);
    schedulePush(fresh);
  }, [writeLocal, schedulePush]);

  // aplica uma mutação sobre uma cópia do estado atual e persiste
  const up = (fn) => {
    const next = clone(db);
    fn(next);
    persist(next);
  };

  const log = (d, msg) => {
    d.feed = [msg, ...(d.feed || [])].slice(0, 12);
  };

  // ---------- SELETORES (engenharia de custos) ----------
  const custoProduto = useCallback(
    (prod) =>
      prod.ficha.reduce((t, item) => {
        const ins = db.insumos.find((i) => i.id === item.id);
        return t + (ins ? ins.custo * item.qtd : 0);
      }, 0),
    [db.insumos]
  );

  const precoVenda = (p) => (p.promo && p.promo > 0 ? p.promo : p.preco);
  const margemProduto = useCallback(
    (p) => {
      const pv = precoVenda(p);
      const c = custoProduto(p);
      return pv > 0 ? (pv - c) / pv : 0;
    },
    [custoProduto]
  );

  const totalPedido = useCallback(
    (ped) => {
      if (ped.total != null) return ped.total; // pedido importado com valor fechado (ex.: desconto do histórico)
      return totalVenda(ped.itens, db.produtos);
    },
    [db.produtos]
  );

  // ---------- AÇÕES INTEGRADAS ----------

  // Pedidos → cria recebível no financeiro
  const criarPedido = (clienteId, itens, canal) =>
    up((d) => {
      const id = 1000 + Math.floor(Math.random() * 9000);
      const hojeISO = new Date().toISOString().slice(0, 10);
      const ped = { id, clienteId, canal, status: "Novo", pagamento: "Pendente", itens, obs: "", criado: "hoje", data: hojeISO, ts: Date.now(), por: usuarioAtual() };
      d.pedidos.unshift(ped);
      const total = totalVenda(itens, d.produtos);
      d.financeiro.unshift({ id: uid(), tipo: "receita", cat: "Vendas", desc: `Pedido #${id}`, valor: total, status: "aberto", venc: "hoje", origem: "Pedidos" });
      const cli = d.clientes.find((c) => c.id === clienteId);
      log(d, `Pedido #${id} criado (${canal}) — ${cli ? cli.nome : "cliente"} · recebível lançado`);
    });

  // Pedido → gera ordens de produção (PCP)
  const enviarProducao = (pedidoId) =>
    up((d) => {
      const ped = d.pedidos.find((p) => p.id === pedidoId);
      if (!ped) return;
      ped.status = "Produção";
      ped.itens.forEach((it) => {
        d.ordens.unshift({
          id: 5000 + Math.floor(Math.random() * 999),
          produtoId: it.id, qtd: it.qtd, status: "Fila",
          lote: "L-" + uid().slice(0, 4).toUpperCase(), pedidoId,
        });
      });
      log(d, `Pedido #${pedidoId} → produção · ${ped.itens.length} ordem(ns) na fila`);
    });

  // Ordem de produção avança. Ao concluir: consome insumos e gera estoque.
  const avancarOrdem = (ordemId) =>
    up((d) => {
      const o = d.ordens.find((x) => x.id === ordemId);
      if (!o) return;
      if (o.status === "Fila") {
        o.status = "Produzindo";
        log(d, `OP #${o.id} iniciada — lote ${o.lote}`);
      } else if (o.status === "Produzindo") {
        o.status = "Pronto";
        const prod = d.produtos.find((p) => p.id === o.produtoId);
        if (prod) {
          // baixa de insumos (rastreabilidade de consumo)
          prod.ficha.forEach((item) => {
            const ins = d.insumos.find((i) => i.id === item.id);
            if (ins) ins.estoque = Math.max(0, +(ins.estoque - item.qtd * o.qtd).toFixed(3));
          });
          prod.estoque += o.qtd;
        }
        log(d, `OP #${o.id} concluída — ${o.qtd}× ${prod ? prod.nome : ""} ao estoque · insumos baixados`);
      }
    });

  // Entrega/venda: baixa estoque acabado, liquida caixa, credita cashback
  const entregarPedido = (pedidoId) =>
    up((d) => {
      const ped = d.pedidos.find((p) => p.id === pedidoId);
      if (!ped) return;
      ped.itens.forEach((it) => {
        const prod = d.produtos.find((p) => p.id === it.id);
        if (prod) prod.estoque = Math.max(0, prod.estoque - it.qtd);
      });
      ped.status = "Entregue";
      ped.pagamento = ped.pagamento === "Pendente" ? "PIX" : ped.pagamento;
      const lanc = d.financeiro.find((l) => l.desc.includes(`#${pedidoId}`) && l.tipo === "receita");
      const total = totalVenda(ped.itens, d.produtos);
      if (lanc) lanc.status = "pago";
      const cli = d.clientes.find((c) => c.id === ped.clienteId);
      if (cli) {
        cli.cashback = +(cli.cashback + total * 0.03).toFixed(2);
        cli.pontos += Math.round(total);
        cli.pedidos += 1;
        cli.gasto += total;
        cli.ultimo = "agora";
      }
      log(d, `Pedido #${pedidoId} entregue — caixa liquidado · +${(total * 0.03).toFixed(2)} cashback ao cliente`);
    });

  const cancelarPedido = (pedidoId) =>
    up((d) => {
      const ped = d.pedidos.find((p) => p.id === pedidoId);
      if (!ped) return;
      ped.status = "Cancelado";
      const lanc = d.financeiro.find((l) => l.desc.includes(`#${pedidoId}`) && l.tipo === "receita");
      if (lanc && lanc.status !== "pago") lanc.status = "cancelado";
      log(d, `Pedido #${pedidoId} cancelado — recebível estornado`);
    });

  // Compras: recebe insumo, gera pagável
  const receberCompra = (insumoId, qtd, custoTotal, fornecedor) =>
    up((d) => {
      const ins = d.insumos.find((i) => i.id === insumoId);
      if (!ins) return;
      ins.estoque += qtd;
      d.financeiro.unshift({ id: uid(), tipo: "despesa", cat: "Matéria-prima", desc: `Compra ${ins.nome} (${fornecedor})`, valor: custoTotal, status: "aberto", venc: "30d", origem: "Compras" });
      log(d, `Recebido ${qtd} ${ins.un} de ${ins.nome} — estoque reposto · pagável lançado`);
    });

  // Compra/investimento: repõe estoque (se for insumo do catálogo) ou registra
  // um custo avulso ("Outros"), sempre com data, para o controle do investido.
  const registrarCompra = ({ insumoId, nomeManual, qtd, custoTotal, data }) =>
    up((d) => {
      const hojeISO = new Date().toISOString().slice(0, 10);
      const dia = data || hojeISO;
      let nome = (nomeManual || "").trim() || "Item";
      if (insumoId) {
        const ins = d.insumos.find((i) => i.id === insumoId);
        if (ins) {
          ins.estoque = +(ins.estoque + (Number(qtd) || 0)).toFixed(3);
          nome = ins.nome;
        }
      }
      const valor = +(Number(custoTotal) || 0).toFixed(2);
      d.financeiro.unshift({
        id: uid(), tipo: "despesa", cat: "Compras",
        desc: `Compra: ${nome}${qtd ? ` (${qtd})` : ""}`,
        valor, status: "pago", venc: dia === hojeISO ? "hoje" : dia,
        origem: "Compras", data: dia,
        insumoId: insumoId || null, qtd: Number(qtd) || 0, nome, por: usuarioAtual(),
      });
      log(d, `Compra registrada — ${nome} · R$ ${valor.toFixed(2)} (${dia})`);
    });

  // Edita uma compra do histórico. Ajusta o estoque do insumo pela diferença
  // de quantidade e atualiza valor/data/descrição.
  const editarCompra = (id, { valor, qtd, data, nome }) =>
    up((d) => {
      const l = d.financeiro.find((x) => x.id === id && x.origem === "Compras");
      if (!l) return;
      if (l.insumoId && qtd != null) {
        const ins = d.insumos.find((i) => i.id === l.insumoId);
        if (ins) {
          const delta = (Number(qtd) || 0) - (Number(l.qtd) || 0);
          ins.estoque = Math.max(0, +(ins.estoque + delta).toFixed(3));
        }
        l.qtd = Number(qtd) || 0;
      }
      if (valor != null) l.valor = +(Number(valor) || 0).toFixed(2);
      if (data != null) { l.data = data; l.venc = data; }
      if (!l.insumoId && nome != null && nome.trim()) l.nome = nome.trim();
      const base = l.insumoId ? (d.insumos.find((i) => i.id === l.insumoId)?.nome || l.nome || "Item") : (l.nome || "Item");
      l.desc = `Compra: ${base}${l.qtd ? ` (${l.qtd})` : ""}`;
      log(d, `Compra editada — ${base} · R$ ${(l.valor || 0).toFixed(2)}`);
    });

  // Exclui uma compra do histórico e devolve (subtrai) o estoque que ela somou.
  const excluirCompra = (id) =>
    up((d) => {
      const i = d.financeiro.findIndex((x) => x.id === id && x.origem === "Compras");
      if (i < 0) return;
      const l = d.financeiro[i];
      if (l.insumoId) {
        const ins = d.insumos.find((x) => x.id === l.insumoId);
        if (ins) ins.estoque = Math.max(0, +(ins.estoque - (Number(l.qtd) || 0)).toFixed(3));
      }
      d.financeiro.splice(i, 1);
      log(d, `Compra excluída — ${l.nome || l.desc}`);
    });

  const liquidar = (lancId) =>
    up((d) => {
      const l = d.financeiro.find((x) => x.id === lancId);
      if (l) { l.status = "pago"; log(d, `Baixa financeira — ${l.desc} · ${l.tipo}`); }
    });

  // Lançamento financeiro manual (despesa como aluguel/luz/gás, ou receita avulsa).
  const lancarFinanceiro = ({ tipo, cat, desc, valor, venc, status, data }) =>
    up((d) => {
      const hojeISO = new Date().toISOString().slice(0, 10);
      const t = tipo === "receita" ? "receita" : "despesa";
      d.financeiro.unshift({
        id: uid(),
        tipo: t,
        cat: (cat || "").trim() || (t === "receita" ? "Outras receitas" : "Despesa"),
        desc: (desc || "").trim() || "Lançamento manual",
        valor: Math.max(0, Number(valor) || 0),
        status: status === "pago" ? "pago" : "aberto",
        venc: (venc || "").trim() || "hoje",
        origem: "Manual",
        data: data || hojeISO,
        por: usuarioAtual(),
      });
      log(d, `Lançamento manual — ${t} · R$ ${(Number(valor) || 0).toFixed(2)} · ${(desc || "").trim() || "sem descrição"}`);
    });

  // Remove um lançamento (usado apenas para lançamentos manuais na UI).
  const excluirLancamento = (id) =>
    up((d) => {
      const i = d.financeiro.findIndex((x) => x.id === id);
      if (i >= 0) { const [rm] = d.financeiro.splice(i, 1); log(d, `Lançamento removido — ${rm.desc}`); }
    });

  // Define o saldo inicial do caixa (o dinheiro que já existe hoje).
  const definirSaldoInicial = (valor) =>
    up((d) => {
      d.saldoInicial = Math.max(0, Number(valor) || 0);
      log(d, `Saldo inicial de caixa definido — R$ ${(Number(valor) || 0).toFixed(2)}`);
    });

  // Prévia da importação (não grava) — usada pela tela de Importação.
  const previewImportacao = (linhas, opts) => planejarImport(linhas, dbRef.current, opts);

  // Importa o histórico: clientes, vendas (com desconto por qtd) e o consumo de
  // insumos (backflush) — lançando a compra de produção. Opcionalmente zera os
  // dados de teste antes.
  const importarHistorico = (linhas, opts = {}) => {
    const plano = planejarImport(linhas, dbRef.current, opts);
    up((d) => {
      if (opts.zerar) {
        d.pedidos = []; d.clientes = []; d.financeiro = []; d.ordens = [];
        d.produtos.forEach((p) => { p.estoque = 0; });
        d.insumos.forEach((i) => { i.estoque = 0; });
        d.seqPedido = 1042;
      }
      const nomeById = {};
      const idmap = {};
      plano.clientes.forEach((c) => {
        nomeById[c.id] = c.nome;
        const novo = {
          id: uid(), nome: c.nome, tel: (c.tel || "").toString(), wpp: !!c.tel,
          aniv: "—", origem: "Histórico", cashback: 0, pontos: 0,
          pedidos: c.pedidos, gasto: Math.round(c.gasto * 100) / 100, ultimo: "—",
        };
        idmap[c.id] = novo.id;
        d.clientes.unshift(novo);
      });
      // pedidos + recebíveis (do mais antigo para o mais novo → números crescentes)
      plano.pedidos.slice().reverse().forEach((pe) => {
        const numero = calcNumero(d); d.seqPedido = numero;
        const pago = pe.statusPag === "pago";
        d.pedidos.unshift({
          id: numero, numero, clienteId: idmap[pe.clienteId] || null, canal: pe.canal,
          status: "Entregue", pagamento: pago ? "Pago" : "Pendente", forma: pe.forma,
          itens: pe.itens, total: pe.total, obs: "", criado: "histórico", data: pe.data,
          ts: new Date(pe.data + "T12:00:00").getTime(), importado: true,
        });
        d.financeiro.unshift({
          id: uid(), tipo: "receita", cat: "Vendas",
          desc: `Pedido #${numero} — ${nomeById[pe.clienteId] || "cliente"}`,
          valor: pe.total, status: pago ? "pago" : "aberto", venc: pe.data, data: pe.data, origem: "Importação",
        });
      });
      // "compra para produção" das vendas (custo dos insumos consumidos)
      const custo = plano.resumo.custoInsumos;
      const dia0 = plano.resumo.periodo ? plano.resumo.periodo[0] : new Date().toISOString().slice(0, 10);
      if (custo > 0) {
        d.financeiro.unshift({
          id: uid(), tipo: "despesa", cat: "Matéria-prima",
          desc: "Compra de insumos p/ produção (histórico importado)",
          valor: Math.round(custo * 100) / 100, status: "pago", venc: dia0, data: dia0, origem: "Compras",
        });
      }
      const r = plano.resumo;
      log(d, `🗂️ Histórico importado — ${r.nPedidos} pedidos · ${r.nItens} itens · faturamento R$ ${r.faturamento.toFixed(2)} · insumos R$ ${r.custoInsumos.toFixed(2)}`);
    });
    return plano.resumo;
  };

  const setPagamento = (pedidoId, forma) =>
    up((d) => {
      const p = d.pedidos.find((x) => x.id === pedidoId);
      if (p) p.pagamento = forma;
    });

  const despacharEntrega = (pedidoId, entregadorId) =>
    up((d) => {
      const e = d.entregadores.find((x) => x.id === entregadorId);
      const p = d.pedidos.find((x) => x.id === pedidoId);
      if (e) { e.status = "Em rota"; e.entregas += 1; }
      if (p) p.entregadorId = entregadorId;
      log(d, `Rota despachada — pedido #${pedidoId} com ${e ? e.nome : "entregador"}`);
    });

  // Venda Rápida: registro ágil (balcão/apps). Já entra pago e baixa estoque —
  // sem passar pelo fluxo de produção. É o "controle rápido" do dia a dia.
  // dataISO (yyyy-mm-dd) permite lançar vendas de dias passados.
  // clienteId (opcional) vincula a venda a um cliente cadastrado.
  const registrarVendaRapida = (itens, canal, forma, quando, dataISO, clienteId, desconto, obs) =>
    up((d) => {
      const id = 7000 + Math.floor(Math.random() * 2999);
      const bruto = totalVenda(itens, d.produtos);
      const desc = Math.max(0, Math.min(bruto, Number(desconto) || 0));
      const total = +(bruto - desc).toFixed(2);
      const hojeISO = new Date().toISOString().slice(0, 10);
      const dia = dataISO || hojeISO;
      const ts = dataISO && dataISO !== hojeISO ? new Date(dia + "T12:00:00").getTime() : Date.now();
      d.pedidos.unshift({
        id, clienteId: clienteId || null, canal, status: "Entregue", pagamento: forma,
        itens, obs: (obs || "").trim(), criado: quando, rapida: true, ts, data: dia, total, desconto: desc || 0, por: usuarioAtual(),
      });
      itens.forEach((it) => {
        const p = d.produtos.find((x) => x.id === it.id);
        if (p) p.estoque = Math.max(0, p.estoque - it.qtd);
      });
      d.financeiro.unshift({
        id: uid(), tipo: "receita", cat: "Vendas",
        desc: `Venda rápida #${id} (${canal})${desc ? ` · desc. R$ ${desc.toFixed(2)}` : ""}`,
        valor: total, status: "pago", venc: dia === hojeISO ? "hoje" : dia, origem: "Venda Rápida", data: dia,
      });
      // vincula ao cliente: cashback 3%, pontos e histórico (sobre o valor líquido)
      if (clienteId) {
        const cli = d.clientes.find((c) => c.id === clienteId);
        if (cli) {
          cli.cashback = +(cli.cashback + total * 0.03).toFixed(2);
          cli.pontos += Math.round(total);
          cli.pedidos += 1;
          cli.gasto += total;
          cli.ultimo = "agora";
        }
      }
      const un = itens.reduce((t, i) => t + i.qtd, 0);
      log(d, `Venda rápida #${id} — ${canal} · ${un} un · ${forma}${desc ? ` · desconto R$ ${desc.toFixed(2)}` : ""} · caixa +${total.toFixed(2)}`);
    });

  // Exclui uma venda rápida: devolve o estoque, tira a receita do caixa e
  // reverte cashback/pontos/gasto do cliente.
  const excluirVendaRapida = (pedidoId) =>
    up((d) => {
      const idx = d.pedidos.findIndex((x) => x.id === pedidoId && x.rapida);
      if (idx < 0) return;
      const v = d.pedidos[idx];
      const total = v.total != null ? v.total : totalVenda(v.itens, d.produtos);
      v.itens.forEach((it) => { const p = d.produtos.find((x) => x.id === it.id); if (p) p.estoque = +(p.estoque + it.qtd).toFixed(3); });
      const fi = d.financeiro.findIndex((f) => f.origem === "Venda Rápida" && f.desc && f.desc.includes(`#${pedidoId}`));
      if (fi >= 0) d.financeiro.splice(fi, 1);
      if (v.clienteId) {
        const cli = d.clientes.find((c) => c.id === v.clienteId);
        if (cli) {
          cli.cashback = Math.max(0, +(cli.cashback - total * 0.03).toFixed(2));
          cli.pontos = Math.max(0, cli.pontos - Math.round(total));
          cli.pedidos = Math.max(0, cli.pedidos - 1);
          cli.gasto = Math.max(0, +(cli.gasto - total).toFixed(2));
        }
      }
      d.pedidos.splice(idx, 1);
      log(d, `Venda rápida #${pedidoId} excluída — estoque e caixa revertidos`);
    });

  // Edita dados leves de uma venda rápida (canal, forma, data) sem mexer nos itens.
  const editarVendaRapida = (pedidoId, { canal, forma, data, quando }) =>
    up((d) => {
      const v = d.pedidos.find((x) => x.id === pedidoId && x.rapida);
      if (!v) return;
      if (canal != null) v.canal = canal;
      if (forma != null) v.pagamento = forma;
      if (quando != null) v.criado = quando;
      if (data != null) { v.data = data; v.ts = new Date(data + "T12:00:00").getTime(); }
      const fi = d.financeiro.find((f) => f.origem === "Venda Rápida" && f.desc && f.desc.includes(`#${pedidoId}`));
      if (fi) {
        if (canal != null) fi.desc = `Venda rápida #${pedidoId} (${canal})`;
        if (data != null) { fi.data = data; fi.venc = data; }
      }
      log(d, `Venda rápida #${pedidoId} editada`);
    });

  // Pedido vindo da loja online: cadastra o cliente E cria o pedido de uma vez
  // (um único passo, para não perder dados entre gravações).
  // Próximo número de pedido (sequência limpa, ex.: 1043, 1044…), persistida em d.seqPedido.
  // Ignora os números de venda rápida (7000+) para a sequência não pular.
  const calcNumero = (d) => {
    const nums = (d.pedidos || [])
      .map((p) => Number(p.numero != null ? p.numero : p.id))
      .filter((n) => Number.isFinite(n) && n < 7000);
    return Math.max(1042, d.seqPedido || 0, ...(nums.length ? nums : [0])) + 1;
  };

  const pedidoSite = ({ nome, tel, itens, forma }) => {
    const numero = calcNumero(db);
    const hojeISO = new Date().toISOString().slice(0, 10);
    const ts = Date.now();
    up((d) => {
      const cid = uid();
      d.clientes.unshift({
        id: cid, nome: (nome || "").trim() || "Cliente do site", tel: (tel || "").trim(),
        wpp: true, aniv: "—", origem: "Site", cashback: 0, pontos: 0, pedidos: 0, gasto: 0, ultimo: "agora",
      });
      d.seqPedido = numero;
      const total = totalVenda(itens, d.produtos);
      const pagamento = forma === "pix" ? "Aguardando PIX" : "A combinar";
      d.pedidos.unshift({ id: numero, numero, clienteId: cid, canal: "Site", status: "Novo", pagamento, forma: forma || null, itens, obs: "", criado: "hoje", data: hojeISO, ts });
      d.financeiro.unshift({ id: uid(), tipo: "receita", cat: "Vendas", desc: `Pedido #${numero}`, valor: total, status: "aberto", venc: "hoje", origem: "Pedidos", data: hojeISO });
      log(d, `Pedido #${numero} (Site) — ${nome || "cliente"} · ${pagamento} · recebível lançado`);
    });
    // Envia o pedido para a nuvem (fila) para aparecer no painel do dono.
    // Segue mesmo se o dono não estiver logado — é o visitante inserindo.
    // Logado, o pedido já entrou direto no painel: mandar para a fila duplicaria.
    if (!loggedInRef.current) enviarPedidoOnline({ numero, nome, tel, itens, forma: forma || null, criadoISO: hojeISO, ts })
      .then((r) => { if (!r.ok) console.error("Pedido online não enviado ao painel:", r.erro); })
      .catch((e) => console.error("Pedido online não enviado ao painel:", e));
    return numero;
  };

  // Painel do dono: puxa os pedidos feitos na loja online e os absorve no
  // ERP (cria cliente, pedido e recebível), gravando na nuvem compartilhada.
  const absorverPedidosOnline = async () => {
    if (!cloudEnabled || !loggedInRef.current || absorvendoRef.current) return 0;
    absorvendoRef.current = true;
    try { return await absorverFila(); } finally { absorvendoRef.current = false; }
  };
  const absorverFila = async () => {
    const { data } = await puxarPedidosOnline();
    if (!data || !data.length) return 0;
    // Parte sempre do estado mais recente da nuvem: a tela pode estar aberta há
    // horas, e gravar a cópia dela apagaria o que outro aparelho lançou. Se há
    // alteração local ainda não enviada, espera — o pedido continua na fila.
    if (naoEnviadoRef.current) return 0;
    const { data: nuvem, erro } = await puxarEstado();
    if (erro || !nuvem || naoEnviadoRef.current || !loggedInRef.current) return 0;
    const next = aplicarCatalogo(clone(nuvem));
    const idsOk = [];
    data.forEach((row) => {
      if (next.pedidos.some((p) => p.onlineId === row.id)) { idsOk.push(row.id); return; }
      const pl = row.payload || {};
      const cid = uid();
      next.clientes.unshift({
        id: cid, nome: (pl.nome || "").trim() || "Cliente do site", tel: (pl.tel || "").trim(),
        wpp: true, aniv: "—", origem: "Site", cashback: 0, pontos: 0, pedidos: 0, gasto: 0, ultimo: "agora",
      });
      let numero = Number(pl.numero) || calcNumero(next);
      if (next.pedidos.some((p) => (p.numero || p.id) === numero)) numero = calcNumero(next);
      next.seqPedido = Math.max(next.seqPedido || 0, numero);
      const itens = Array.isArray(pl.itens) ? pl.itens : [];
      const total = totalVenda(itens, next.produtos);
      const pagamento = pl.forma === "pix" ? "Aguardando PIX" : "A combinar";
      const dia = pl.criadoISO || new Date().toISOString().slice(0, 10);
      next.pedidos.unshift({ id: numero, numero, onlineId: row.id, clienteId: cid, canal: "Site", status: "Novo", pagamento, forma: pl.forma || null, itens, obs: "", criado: "loja online", data: dia, ts: pl.ts || Date.now() });
      next.financeiro.unshift({ id: uid(), tipo: "receita", cat: "Vendas", desc: `Pedido #${numero}`, valor: total, status: "aberto", venc: "hoje", origem: "Pedidos", data: dia });
      log(next, `🌐 Pedido online #${numero} recebido — ${pl.nome || "cliente"} · ${pagamento}`);
      idsOk.push(row.id);
    });
    setDb(next);
    dbRef.current = next;
    writeLocal(next);
    const r = await gravarEstado(next);
    if (r.ok) {
      setCloudStatus((s) => ({ ...s, lastSync: Date.now(), error: null }));
      await marcarPedidosProcessados(idsOk);
    }
    return idsOk.length;
  };
  absorbRef.current = absorverPedidosOnline;

  // Confirma o pagamento de um pedido (ex.: comprovante do PIX recebido).
  const marcarPago = (pedidoId) =>
    up((d) => {
      const p = d.pedidos.find((x) => x.id === pedidoId);
      if (!p) return;
      p.pagamento = "Pago";
      const fin = d.financeiro.find((f) => f.tipo === "receita" && f.desc && f.desc.includes(`#${pedidoId}`));
      if (fin) fin.status = "pago";
      log(d, `Pedido #${pedidoId} — pagamento confirmado ✅`);
    });

  // Marca o pedido como pendente de pagamento (volta o recebível para "aberto").
  const marcarPendente = (pedidoId) =>
    up((d) => {
      const p = d.pedidos.find((x) => x.id === pedidoId);
      if (!p) return;
      p.pagamento = "Pendente";
      const fin = d.financeiro.find((f) => f.tipo === "receita" && f.desc && f.desc.includes(`#${pedidoId}`));
      if (fin) fin.status = "aberto";
      log(d, `Pedido #${pedidoId} — marcado como pendente de pagamento ⏳`);
    });

  // Cadastro de cliente (CRM)
  const criarCliente = (dados) =>
    up((d) => {
      const c = {
        id: uid(),
        nome: (dados.nome || "").trim() || "Cliente",
        tel: (dados.tel || "").trim(),
        wpp: !!dados.wpp,
        aniv: (dados.aniv || "").trim() || "—",
        origem: (dados.origem || "").trim() || "Cadastro",
        cashback: 0, pontos: 0, pedidos: 0, gasto: 0, ultimo: "—",
      };
      d.clientes.unshift(c);
      log(d, `Cliente cadastrado — ${c.nome}`);
    });

  // Edita os dados cadastrais de um cliente (não mexe em gasto/pontos/histórico).
  const editarCliente = (id, dados) =>
    up((d) => {
      const c = d.clientes.find((x) => x.id === id);
      if (!c) return;
      if (dados.nome != null && dados.nome.trim()) c.nome = dados.nome.trim();
      if (dados.tel != null) c.tel = dados.tel.trim();
      if (dados.wpp != null) c.wpp = !!dados.wpp;
      if (dados.aniv != null) c.aniv = dados.aniv.trim() || "—";
      if (dados.origem != null && dados.origem.trim()) c.origem = dados.origem.trim();
      log(d, `Cliente atualizado — ${c.nome}`);
    });

  // Exclui o cadastro do cliente. Os pedidos ficam, só perdem o vínculo.
  const excluirCliente = (id) =>
    up((d) => {
      const c = d.clientes.find((x) => x.id === id);
      d.clientes = d.clientes.filter((x) => x.id !== id);
      d.pedidos.forEach((p) => { if (p.clienteId === id) p.clienteId = null; });
      if (c) log(d, `Cliente excluído — ${c.nome}`);
    });

  // Limpa TODOS os dados de exemplo para começar a jornada real do zero:
  // zera pedidos, ordens, clientes, financeiro, entregadores, fornecedores
  // e o estoque (insumos e produtos). Mantém o catálogo e os custos.
  const limparExemplos = () =>
    up((d) => {
      d.pedidos = [];
      d.ordens = [];
      d.clientes = [];
      d.financeiro = [];
      d.entregadores = [];
      d.fornecedores = [];
      d.insumos.forEach((i) => { i.estoque = 0; });
      d.produtos.forEach((p) => { p.estoque = 0; });
      d.feed = ["Base limpa — pronta para os dados reais 🍮"];
    });

  // Produção direta: registra X pudins prontos no estoque, abatendo os
  // insumos da ficha técnica (mesma lógica do PCP, porém em 1 clique).
  const produzir = (produtoId, qtd) =>
    up((d) => {
      const prod = d.produtos.find((p) => p.id === produtoId);
      const n = Math.floor(Number(qtd) || 0);
      if (!prod || n <= 0) return;
      prod.ficha.forEach((item) => {
        const ins = d.insumos.find((i) => i.id === item.id);
        if (ins) ins.estoque = Math.max(0, +(ins.estoque - item.qtd * n).toFixed(3));
      });
      prod.estoque += n;
      log(d, `Produção: +${n}× ${prod.nome} ao estoque pronto · insumos baixados`);
    });

  // --- Gestão de estoque (insumos) ---
  const criarInsumo = (dados) =>
    up((d) => {
      const nome = (dados.nome || "").trim() || "Novo insumo";
      d.insumos.push({
        id: uid(), nome, cat: (dados.cat || "Outros").trim() || "Outros", un: (dados.un || "un").trim() || "un",
        custo: Math.max(0, Number(dados.custo) || 0), estoque: Math.max(0, Number(dados.estoque) || 0),
        min: Math.max(0, Number(dados.min) || 0), max: Math.max(0, Number(dados.max) || 0),
      });
      log(d, `Insumo cadastrado — ${nome}`);
    });

  const editarInsumo = (id, dados) =>
    up((d) => {
      const i = d.insumos.find((x) => x.id === id);
      if (!i) return;
      if (dados.nome != null && dados.nome.trim()) i.nome = dados.nome.trim();
      if (dados.cat != null && dados.cat.trim()) i.cat = dados.cat.trim();
      if (dados.un != null && dados.un.trim()) i.un = dados.un.trim();
      if (dados.custo != null) i.custo = Math.max(0, Number(dados.custo) || 0);
      if (dados.estoque != null) i.estoque = Math.max(0, +(Number(dados.estoque) || 0).toFixed(3));
      if (dados.min != null) i.min = Math.max(0, Number(dados.min) || 0);
      if (dados.max != null) i.max = Math.max(0, Number(dados.max) || 0);
      log(d, `Insumo atualizado — ${i.nome}`);
    });

  const excluirInsumo = (id) =>
    up((d) => {
      const i = d.insumos.find((x) => x.id === id);
      d.insumos = d.insumos.filter((x) => x.id !== id);
      d.produtos.forEach((p) => { if (Array.isArray(p.ficha)) p.ficha = p.ficha.filter((f) => f.id !== id); });
      if (i) log(d, `Insumo excluído — ${i.nome}`);
    });

  // Ajusta diretamente o estoque de um produto pronto (inventário / correção).
  const ajustarEstoqueProduto = (id, qtd) =>
    up((d) => {
      const p = d.produtos.find((x) => x.id === id);
      if (!p) return;
      p.estoque = Math.max(0, Math.floor(Number(qtd) || 0));
      log(d, `Estoque pronto ajustado — ${p.nome}: ${p.estoque}`);
    });

  // --- Catálogo de produtos (CRUD pelo painel) ---
  const limparFicha = (ficha) => (Array.isArray(ficha) ? ficha : [])
    .map((f) => ({ id: f.id, qtd: Number(f.qtd) || 0 }))
    .filter((f) => f.id && f.qtd > 0);

  const criarProduto = (dados) =>
    up((d) => {
      const nome = (dados.nome || "").trim() || "Novo pudim";
      const prod = {
        id: "p_" + uid(),
        nome,
        sabor: (dados.sabor || "").trim() || "Outros",
        porte: (dados.porte || "").trim() || "Individual",
        cat: (dados.cat || "").trim() || "Especial",
        tamanho: (dados.tamanho || "").trim() || "",
        emoji: (dados.emoji || "🍮").trim() || "🍮",
        grad: dados.grad || "linear-gradient(135deg,#C77B3B,#E0A45C)",
        sku: (dados.sku || "").trim() || ("PUD-" + Date.now().toString().slice(-5)),
        preco: Math.max(0, Number(dados.preco) || 0),
        promo: null,
        promoUnit: dados.promoUnit != null && dados.promoUnit !== "" ? Math.max(0, Number(String(dados.promoUnit).replace(",", ".")) || 0) : null,
        combo: (dados.combo || "").trim() || null,
        tempo: Number(dados.tempo) || 70,
        rendimento: Number(dados.rendimento) || 1,
        validade: Number(dados.validade) || 5,
        estoque: 0,
        ficha: limparFicha(dados.ficha),
      };
      d.produtos.push(prod);
      log(d, `Produto cadastrado — ${nome}`);
    });

  const editarProduto = (id, dados) =>
    up((d) => {
      const p = d.produtos.find((x) => x.id === id);
      if (!p) return;
      if (dados.nome != null && dados.nome.trim()) p.nome = dados.nome.trim();
      if (dados.sabor != null && dados.sabor.trim()) p.sabor = dados.sabor.trim();
      if (dados.porte != null) p.porte = dados.porte.trim();
      if (dados.cat != null && dados.cat.trim()) p.cat = dados.cat.trim();
      if (dados.tamanho != null) p.tamanho = dados.tamanho.trim();
      if (dados.emoji != null && dados.emoji.trim()) p.emoji = dados.emoji.trim();
      if (dados.preco != null) p.preco = Math.max(0, Number(dados.preco) || 0);
      if (dados.promoUnit !== undefined) p.promoUnit = (dados.promoUnit === "" || dados.promoUnit == null) ? null : Math.max(0, Number(String(dados.promoUnit).replace(",", ".")) || 0);
      if (dados.combo !== undefined) p.combo = (dados.combo || "").trim() || null;
      if (Array.isArray(dados.ficha)) p.ficha = limparFicha(dados.ficha);
      log(d, `Produto atualizado — ${p.nome}`);
    });

  const excluirProduto = (id) =>
    up((d) => {
      const p = d.produtos.find((x) => x.id === id);
      d.produtos = d.produtos.filter((x) => x.id !== id);
      if (p) log(d, `Produto excluído — ${p.nome}`);
    });

  // Aplica o catálogo de custos do seed (custos reais, gás, insumos novos)
  // sobre os dados atuais, SEM apagar vendas, clientes ou estoque.
  const sincronizarCatalogo = () =>
    up((d) => {
      aplicarCatalogo(d);
      log(d, "Catálogo atualizado — produtos, ingredientes e custos realinhados");
    });

  return {
    db, theme, toggleTheme, resetar, sincronizarCatalogo, criarCliente, editarCliente, excluirCliente, limparExemplos, pedidoSite, produzir, marcarPago, marcarPendente,
    criarInsumo, editarInsumo, excluirInsumo, ajustarEstoqueProduto,
    criarProduto, editarProduto, excluirProduto,
    buscarPedidosOnline: absorverPedidosOnline, previewImportacao, importarHistorico,
    // nuvem (login + sincronização)
    cloud,
    // seletores
    custoProduto, margemProduto, totalPedido, precoVenda, precoLinha, precificarVenda, totalVenda,
    // ações
    criarPedido, enviarProducao, avancarOrdem, entregarPedido, cancelarPedido,
    receberCompra, registrarCompra, editarCompra, excluirCompra, liquidar, lancarFinanceiro, excluirLancamento, definirSaldoInicial, setPagamento, despacharEntrega, registrarVendaRapida, editarVendaRapida, excluirVendaRapida,
  };
}

// ---------- INDICADORES DERIVADOS (BI) ----------
export function useKPIs(erp) {
  const { db, custoProduto, precoVenda, margemProduto } = erp;
  return useMemo(() => {
    const entregues = db.pedidos.filter((p) => p.status === "Entregue");
    const receitaPaga = db.financeiro.filter((l) => l.tipo === "receita" && l.status === "pago").reduce((t, l) => t + l.valor, 0);
    const aReceber = db.financeiro.filter((l) => l.tipo === "receita" && l.status === "aberto").reduce((t, l) => t + l.valor, 0);
    const aPagar = db.financeiro.filter((l) => l.tipo === "despesa" && l.status === "aberto").reduce((t, l) => t + l.valor, 0);
    const despesasPagas = db.financeiro.filter((l) => l.tipo === "despesa" && l.status === "pago").reduce((t, l) => t + l.valor, 0);
    // Compras de matéria-prima/insumos são CUSTO DE PRODUTO (viram CMV quando vendidos),
    // não despesa operacional — separamos para o DRE não contar o custo duas vezes.
    const ehCusto = (l) => l.cat === "Matéria-prima" || l.cat === "Insumos" || l.origem === "Compras";
    const despesasOperacionais = db.financeiro.filter((l) => l.tipo === "despesa" && l.status === "pago" && !ehCusto(l)).reduce((t, l) => t + l.valor, 0);

    // Receita do pedido: usa o total fechado (ex.: importado com desconto) quando houver.
    const valorPedido = (p) => (p.total != null ? p.total : totalVenda(p.itens, db.produtos));
    const receitaBruta = db.pedidos.filter((p) => p.status !== "Cancelado").reduce((t, p) => t + valorPedido(p), 0);
    const cmv = db.pedidos.filter((p) => p.status !== "Cancelado").reduce((t, p) => t + p.itens.reduce((s, it) => { const pr = db.produtos.find((x) => x.id === it.id); return s + (pr ? custoProduto(pr) * it.qtd : 0); }, 0), 0);
    const lucroBruto = receitaBruta - cmv;

    const vendidos = db.pedidos.filter((p) => p.status !== "Cancelado").reduce((t, p) => t + p.itens.reduce((s, it) => s + it.qtd, 0), 0);
    const produzidos = db.ordens.filter((o) => o.status === "Pronto").reduce((t, o) => t + o.qtd, 0);

    // ranking de produtos
    const rank = {};
    db.pedidos.filter((p) => p.status !== "Cancelado").forEach((p) => p.itens.forEach((it) => { rank[it.id] = (rank[it.id] || 0) + it.qtd; }));
    const topProdutos = Object.entries(rank).map(([id, q]) => ({ prod: db.produtos.find((x) => x.id === id), q })).filter((x) => x.prod).sort((a, b) => b.q - a.q);

    const nPedidos = db.pedidos.filter((p) => p.status !== "Cancelado").length;
    const ticket = nPedidos ? receitaBruta / nPedidos : 0;
    const recorrentes = db.clientes.filter((c) => c.pedidos >= 2).length;
    const margemMedia = db.produtos.length ? db.produtos.reduce((t, p) => t + margemProduto(p), 0) / db.produtos.length : 0;

    const alertasInsumo = db.insumos.filter((i) => i.estoque < i.min);
    const alertasProduto = db.produtos.filter((p) => p.estoque <= 3);

    const porStatus = (s) => db.pedidos.filter((p) => p.status === s).length;

    const saldoInicial = Number(db.saldoInicial) || 0;
    return {
      receitaPaga, aReceber, aPagar, despesasPagas, despesasOperacionais, saldoInicial,
      caixa: saldoInicial + receitaPaga - despesasPagas,
      receitaBruta, cmv, lucroBruto, lucroLiquido: lucroBruto - despesasOperacionais,
      vendidos, produzidos, ticket, recorrentes, margemMedia,
      topProdutos, alertasInsumo, alertasProduto,
      emProducao: porStatus("Produção"), entregues: porStatus("Entregue"),
      cancelados: porStatus("Cancelado"), novos: porStatus("Novo"), prontos: porStatus("Pronto"),
    };
  }, [db, custoProduto, precoVenda, margemProduto]);
}
