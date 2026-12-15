import { useState } from "react";
import { Card, Tag, Btn, Modal } from "../erp/ui";
import { brl, pct } from "../erp/format";

export default function Produtos({ erp }) {
  const { db, custoProduto, margemProduto, precoVenda, excluirProduto } = erp;
  const [q, setQ] = useState("");
  const [modal, setModal] = useState(null); // null | "novo" | produto
  const list = db.produtos.filter((p) => p.nome.toLowerCase().includes(q.toLowerCase()));

  const remover = (p) => { if (window.confirm(`Excluir o produto "${p.nome}"? Essa ação não pode ser desfeita.`)) excluirProduto(p.id); };

  return (
    <>
      <div className="topbar">
        <div><h1>Cadastro de Produtos</h1>
          <div className="sub">Crie, edite e exclua pudins — preço, margem, receita (ficha técnica) e estoque</div></div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <input placeholder="Buscar produto…" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 190 }} />
          <Btn onClick={() => setModal("novo")}>＋ Novo produto</Btn>
        </div>
      </div>

      <div className="grid g4">
        {list.map((p) => {
          const custo = custoProduto(p);
          const m = margemProduto(p);
          const low = p.estoque <= 3;
          return (
            <Card key={p.id} style={{ padding: 0, overflow: "hidden" }}>
              <div style={{ height: 96, background: p.grad, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 44, position: "relative" }}>
                {p.emoji}
                {p.promoUnit != null && <span className="tag t-red" style={{ position: "absolute", top: 10, left: 10 }}>PROMO</span>}
                <span className="tag t-mut" style={{ position: "absolute", top: 10, right: 10 }}>{p.cat}</span>
              </div>
              <div style={{ padding: 15 }}>
                <div className="name" style={{ fontSize: 14 }}>{p.nome}</div>
                <div className="mut" style={{ fontSize: 11.5, marginBottom: 10 }}>{p.sabor} · {p.porte}{p.tamanho ? ` · ${p.tamanho}` : ""}</div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                  <span className="num" style={{ fontSize: 18, fontWeight: 700, color: "var(--brand)" }}>{brl(precoVenda(p))}</span>
                  <Tag cls={m > 0.55 ? "t-grn" : m > 0.35 ? "t-org" : "t-red"}>{pct(m)}</Tag>
                </div>
                <div className="mut" style={{ fontSize: 11.5, marginTop: 6 }}>Custo {brl(custo)} · lucro {brl(precoVenda(p) - custo)}</div>
                <div style={{ display: "flex", gap: 8, marginTop: 12, alignItems: "center", flexWrap: "wrap" }}>
                  <Tag cls={low ? "t-red" : "t-grn"}>{p.estoque} em estoque</Tag>
                  <button className="lixo" title="Editar produto" onClick={() => setModal(p)}>✏️</button>
                  <button className="lixo" title="Excluir produto" onClick={() => remover(p)}>🗑️</button>
                </div>
              </div>
            </Card>
          );
        })}
      </div>

      {modal && <ProdutoModal erp={erp} produto={modal === "novo" ? null : modal} onClose={() => setModal(null)} />}
    </>
  );
}

function ProdutoModal({ erp, produto, onClose }) {
  const { db, criarProduto, editarProduto } = erp;
  const ed = !!produto;
  const [nome, setNome] = useState(produto ? produto.nome : "");
  const [sabor, setSabor] = useState(produto ? produto.sabor || "" : "");
  const [porte, setPorte] = useState(produto ? produto.porte || "" : "Individual");
  const [tamanho, setTamanho] = useState(produto ? produto.tamanho || "" : "");
  const [cat, setCat] = useState(produto ? produto.cat || "" : "Especial");
  const [emoji, setEmoji] = useState(produto ? produto.emoji || "🍮" : "🍮");
  const [preco, setPreco] = useState(produto ? String(produto.preco) : "");
  const [promoUnit, setPromoUnit] = useState(produto && produto.promoUnit != null ? String(produto.promoUnit) : "");
  const [combo, setCombo] = useState(produto ? produto.combo || "" : "");
  const [ficha, setFicha] = useState(produto ? produto.ficha.map((f) => ({ id: f.id, qtd: String(f.qtd) })) : []);
  const [erro, setErro] = useState("");

  const n = (v) => Number(String(v).replace(",", ".")) || 0;
  const addIng = () => setFicha((f) => [...f, { id: db.insumos[0]?.id || "", qtd: "" }]);
  const setIng = (i, campo, val) => setFicha((f) => f.map((r, idx) => (idx === i ? { ...r, [campo]: val } : r)));
  const delIng = (i) => setFicha((f) => f.filter((_, idx) => idx !== i));

  const custo = ficha.reduce((t, r) => { const ins = db.insumos.find((x) => x.id === r.id); return t + (ins ? ins.custo * n(r.qtd) : 0); }, 0);
  const p = n(preco);
  const margem = p ? (p - custo) / p : 0;

  const salvar = () => {
    if (!nome.trim()) { setErro("Informe o nome do produto."); return; }
    if (!(p > 0)) { setErro("Informe um preço de venda válido."); return; }
    const dados = { nome, sabor, porte, tamanho, cat, emoji, preco: p, promoUnit, combo, ficha: ficha.map((r) => ({ id: r.id, qtd: n(r.qtd) })) };
    if (ed) editarProduto(produto.id, dados); else criarProduto(dados);
    onClose();
  };

  return (
    <Modal title={ed ? "✏️ Editar produto" : "＋ Novo produto"} onClose={onClose}>
      <div className="field"><label>Nome *</label>
        <input autoFocus value={nome} placeholder="Ex: Pudim de Coco" onChange={(e) => { setNome(e.target.value); setErro(""); }} /></div>
      <div style={{ display: "flex", gap: 10 }}>
        <div className="field" style={{ flex: 1 }}><label>Sabor</label>
          <input value={sabor} placeholder="Ex: Coco" onChange={(e) => setSabor(e.target.value)} /></div>
        <div className="field" style={{ flex: 1 }}><label>Tamanho/Porte</label>
          <input value={porte} placeholder="Individual / Médio…" onChange={(e) => setPorte(e.target.value)} /></div>
      </div>
      <div style={{ display: "flex", gap: 10 }}>
        <div className="field" style={{ flex: 1 }}><label>Peso/volume</label>
          <input value={tamanho} placeholder="Ex: 120g" onChange={(e) => setTamanho(e.target.value)} /></div>
        <div className="field" style={{ width: 90 }}><label>Emoji</label>
          <input value={emoji} onChange={(e) => setEmoji(e.target.value)} /></div>
        <div className="field" style={{ flex: 1 }}><label>Categoria</label>
          <input value={cat} placeholder="Especial…" onChange={(e) => setCat(e.target.value)} /></div>
      </div>
      <div style={{ display: "flex", gap: 10 }}>
        <div className="field" style={{ flex: 1 }}><label>Preço (R$) *</label>
          <input value={preco} inputMode="decimal" placeholder="Ex: 16,00" onChange={(e) => { setPreco(e.target.value); setErro(""); }} /></div>
        <div className="field" style={{ flex: 1 }}><label>Preço promo (2+ un)</label>
          <input value={promoUnit} inputMode="decimal" placeholder="opcional" onChange={(e) => setPromoUnit(e.target.value)} /></div>
      </div>
      <div className="field"><label>Selo de combo (opcional)</label>
        <input value={combo} placeholder="Ex: 2 por R$ 30" onChange={(e) => setCombo(e.target.value)} /></div>

      <div className="field">
        <label>Receita (ficha técnica) — baixa do estoque ao produzir</label>
        {ficha.length === 0 && <div className="mut" style={{ fontSize: 12, padding: "4px 0" }}>Nenhum ingrediente. Adicione abaixo.</div>}
        {ficha.map((r, i) => {
          const ins = db.insumos.find((x) => x.id === r.id);
          return (
            <div key={i} style={{ display: "flex", gap: 6, marginBottom: 6, alignItems: "center" }}>
              <select value={r.id} onChange={(e) => setIng(i, "id", e.target.value)} style={{ flex: 1 }}>
                {db.insumos.map((x) => <option key={x.id} value={x.id}>{x.nome}</option>)}
              </select>
              <input value={r.qtd} inputMode="decimal" placeholder="qtd" onChange={(e) => setIng(i, "qtd", e.target.value)} style={{ width: 80 }} />
              <span className="mut" style={{ fontSize: 11, width: 34 }}>{ins ? ins.un : ""}</span>
              <button className="lixo" title="Remover" onClick={() => delIng(i)}>✕</button>
            </div>
          );
        })}
        <button className="btn soft mini" onClick={addIng} style={{ marginTop: 4 }}>＋ ingrediente</button>
      </div>

      <div className="pill" style={{ marginBottom: 14, width: "100%", justifyContent: "space-between" }}>
        <span>Custo: <b>{brl(custo)}</b></span>
        <span>Margem: <b style={{ color: margem > 0.55 ? "var(--green)" : margem > 0.35 ? "var(--brand)" : "var(--red)" }}>{pct(margem)}</b></span>
        <span>Lucro: <b>{brl(p - custo)}</b></span>
      </div>

      {erro && <div style={{ marginBottom: 12 }}><span className="tag t-red">{erro}</span></div>}
      <Btn onClick={salvar}>{ed ? "Salvar alterações" : "Cadastrar produto"}</Btn>
    </Modal>
  );
}
