// LitigaRadar - coleta do DJEN do radar bancario de OUTROS ESTADOS (TJGO e TJSP) - roda em Sao Paulo
// O TJSP e o TJGO publicam tanto por dia que a API nao devolve o dia inteiro: a coleta busca termo a termo (parametro texto).
// Parametros (JSON): tribunal, data (AAAA-MM-DD), termo (indice em TERMOS), paginaInicial, paginas, auto (true = continua
// de onde parou e grava o progresso em coleta_progresso_uf), gravar (padrao true), teste (true = so devolve amostras).
import { createClient } from "jsr:@supabase/supabase-js@2";

const BASE = "https://comunicaapi.pje.jus.br/api/v1/comunicacao";

// Termos de busca no DJEN (cada um e consultado separadamente, dia a dia)
// So palavras sem acento: o TJGO publica com entidades HTML e a busca da API nao acha palavra acentuada;
// palavras de 3 letras (RMC, Pix) a API recusa ("sistema muito ocupado")
const TERMOS = ["consignado", "margem", "financeira", "Serasa", "inadimplentes", "seguro", "tarifa", "fraude", "golpe",
  "superendividamento"];

// Todos os temas bancarios (os do radar principal e os extras)
const TEMA = new RegExp([
  "consignad", "\\bRMC\\b", "\\bRCC\\b", "margem consign", "reserva de margem", "cart[aã]o de cr[eé]dito", "empr[eé]stimo",
  "contrato banc", "institui[cç][aã]o financeira", "tarifa", "cesta de servi[cç]os", "pacote de servi[cç]os", "t[ií]tulo de capitaliza",
  "capitaliza[cç][aã]o", "seguro", "descontos? indevid", "repeti[cç][aã]o do ind[eé]bito", "juros remunerat", "taxa m[eé]dia",
  "negativa[cç][aã]o", "cadastro de inadimplentes", "[oó]rg[aã]os? de prote[cç][aã]o ao cr[eé]dito",
  "financiamento de ve[ií]culo", "aliena[cç][aã]o fiduci", "busca e apreens", "Decreto-Lei n?\\.? ?911",
  "serasa", "limpa nome", "d[ií]vida prescrita", "superendividamento", "Lei n?\\.? ?14\\.181", "\\bpix\\b", "golpe",
  "fraude banc", "falsa central", "transa[cç](ão|ões) n[aã]o reconhecid",
].join("|"), "i");
const PARTE = /\bbanco\b|financeira|cr[eé]dito|crefisa|crefaz|facta|agibank|aymor[eé]|omni|santander|ita[uú]|bradesco|caixa econ|nubank|serasa|recovery|ativos s|fidc|pagseguro|pagbank|mercado pago|picpay|stone|sicoob|sicredi|c6|inter\b|safra|volkswagen|toyota|honda|yamaha|porto seguro|losango|portocred|bv\b/i;
const EXCLUI = /criminal|j[uú]ri|penal|viol[eê]ncia dom|execu[cç][aã]o fiscal|sucess[oõ]es|registros p[uú]blicos|tr[aá]fico|fam[ií]lia|alimentos|uni[aã]o est[aá]vel|div[oó]rcio|invent[aá]rio|inf[aâ]ncia|fazenda p[uú]blica|trabalh/i;
const DISPOSITIVO = /julgo (totalmente |parcialmente )?(im)?procedente|julgo extint|dou( parcial)? provimento|nego provimento|conhe[cç]o .{0,60}provimento|homologo|(defiro|indefiro)[^.]{0,80}(tutela|liminar|antecipa[cç][aã]o)|(concedo|denego)[^.]{0,60}(tutela|liminar|seguran[cç]a)|(deferi|indeferi)mento da (tutela|liminar)/i;
const TITULO = /^\s*(Ju[ií]z[a]?( de Direito| Substitut[oa]| Titular| Auxiliar| Federal)?|Desembargador[a]?( Federal)?( Relator[a]?)?|Relator[a]?)\b(.*)$/i;
const NOME = /^[A-ZÁÉÍÓÚÂÊÔÃÕÇ][A-Za-zÁÉÍÓÚÂÊÔÃÕÇáéíóúâêôãõç']+( (d[aeo]s?|e|[A-ZÁÉÍÓÚÂÊÔÃÕÇ][A-Za-zÁÉÍÓÚÂÊÔÃÕÇáéíóúâêôãõç'.]+)){1,7}$/;

// o TJGO publica com entidades HTML (&ccedil;, &atilde; ...): decodifica antes de procurar os temas
const ACENTO: Record<string, string> = { acute: "\u0301", grave: "\u0300", circ: "\u0302", tilde: "\u0303", cedil: "\u0327", uml: "\u0308" };
const entidades = (t: string) => t
  .replace(/&([a-zA-Z])(acute|grave|circ|tilde|cedil|uml);/g, (_, l, a) => (l + ACENTO[a]).normalize("NFC"))
  .replace(/&ordm;/g, "º").replace(/&ordf;/g, "ª").replace(/&sect;/g, "§").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const limpa = (t: string) => entidades(t.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ")).replace(/[ \t]+/g, " ");
const pega = (x: any, ...ks: string[]) => { for (const k of ks) if (x?.[k] != null && x[k] !== "") return x[k]; return null; };

function magistrado(texto: string): { nome: string; cargo: string } | null {
  const linhas = texto.split(/\r?\n/).map((l) => limpa(l).trim()).filter(Boolean);
  for (let i = linhas.length - 1; i >= Math.max(0, linhas.length - 40); i--) {
    const m = linhas[i].match(TITULO);
    if (!m) continue;
    const cargo = m[0].replace(m[5] || "", "").trim();
    const resto = (m[5] || "").replace(/^[\s,:-]+/, "").trim();
    if (NOME.test(resto) && !/vara|comarca|juizado|c[aâ]mara|turma|federal/i.test(resto)) return { nome: resto, cargo };
    const ant = i > 0 ? linhas[i - 1] : "";
    if (NOME.test(ant) && !/vara|comarca|juizado|c[aâ]mara|poder|tribunal|turma/i.test(ant)) return { nome: ant, cargo };
  }
  return null;
}

function trechoDispositivo(t: string): string {
  const m = DISPOSITIVO.exec(t);
  if (!m) return t.slice(-600);
  const ini = Math.max(0, m.index - 250);
  return t.slice(ini, ini + 650).trim();
}

async function sha(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

Deno.serve(async (req) => {
  const body = await req.json().catch(() => ({}));
  // no modo automatico (agendado) responde na hora e trabalha em segundo plano, como a coleta bancaria
  if (body.auto === true && !body.esperar) {
    EdgeRuntime.waitUntil(coletar(body).catch((e) => console.error("coleta uf", e)));
    return Response.json({ aceito: true });
  }
  return Response.json(await coletar(body));
});

async function coletar(body: any) {
  const t0 = Date.now();
  const tribunal = String(body.tribunal || "TJCE").toUpperCase();
  const ontem = new Date(Date.now() - 86400000 - 3 * 3600000).toISOString().slice(0, 10);
  const data = String(body.data || ontem);
  const auto = body.auto === true;
  const gravar = body.gravar !== false && !body.teste;
  const maxPag = Math.min(Number(body.paginas || 120), 400);
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  let pagina = Number(body.paginaInicial || 1);
  let termo = Number(body.termo || 0);
  let falhouAntes = false;
  if (auto) {
    const { data: p } = await db.from("coleta_progresso_uf").select("*").eq("tribunal", tribunal).eq("data", data).maybeSingle();
    if (p?.concluido) return { tribunal, data, ja_concluido: true };
    if (p?.proxima_pagina) pagina = p.proxima_pagina;
    if (p?.termo) termo = p.termo;
    falhouAntes = !!p?.ultimo_status && !String(p.ultimo_status).startsWith("200");
  }

  const orgCache = new Map<string, number>(), magCache = new Map<string, number>();
  async function orgaoId(nome: string | null) {
    if (!nome) return null;
    if (orgCache.has(nome)) return orgCache.get(nome)!;
    await db.from("orgaos").upsert({ tribunal, nome }, { onConflict: "tribunal,nome", ignoreDuplicates: true });
    const { data: o } = await db.from("orgaos").select("id").eq("tribunal", tribunal).eq("nome", nome).maybeSingle();
    if (o) orgCache.set(nome, o.id);
    return o?.id ?? null;
  }
  async function magistradoId(m: { nome: string; cargo: string } | null) {
    if (!m) return null;
    const nome = m.nome.toUpperCase();
    if (magCache.has(nome)) return magCache.get(nome)!;
    await db.from("magistrados").upsert({ tribunal, nome, cargo: m.cargo }, { onConflict: "nome,tribunal", ignoreDuplicates: true });
    const { data: o } = await db.from("magistrados").select("id").eq("tribunal", tribunal).eq("nome", nome).maybeSingle();
    if (o) magCache.set(nome, o.id);
    return o?.id ?? null;
  }

  let candidatas = 0, lidas = 0, gravadas = 0, ultimo = "", fim = false, feitas = 0;
  let base = { lidas: 0, gravadas: 0 };
  if (auto && gravar) {
    const { data: p } = await db.from("coleta_progresso_uf").select("lidas,gravadas").eq("tribunal", tribunal).eq("data", data).maybeSingle();
    if (p) base = { lidas: p.lidas || 0, gravadas: p.gravadas || 0 };
  }
  async function salvarProgresso() {
    if (!auto || !gravar) return;
    await db.from("coleta_progresso_uf").upsert({
      tribunal, data, termo, proxima_pagina: pagina, concluido: fim, lidas: base.lidas + lidas,
      gravadas: base.gravadas + gravadas, ultimo_status: ultimo, atualizado_em: new Date().toISOString(),
    }, { onConflict: "tribunal,data" });
  }
  const amostras: any[] = [];
  const vistos = new Set<string>();
  while (feitas < maxPag && Date.now() - t0 < 115000) {
    const u = BASE + "?siglaTribunal=" + tribunal + "&dataDisponibilizacaoInicio=" + data + "&dataDisponibilizacaoFim=" + data +
      "&pagina=" + pagina + "&itensPorPagina=100" + "&texto=" + encodeURIComponent(TERMOS[termo]);
    let r: Response | null = null;
    for (let tent = 0; tent < 3; tent++) {
      r = await fetch(u, { headers: { accept: "application/json" } }).catch(() => null);
      if (r && r.status !== 429 && r.status < 500) break;
      await new Promise((ok) => setTimeout(ok, 2500 * (tent + 1)));
    }
    ultimo = String(r?.status ?? "falha");
    if (!r || !r.ok) {
      // o mesmo termo falhou de novo na rodada seguinte: pula para o proximo termo em vez de travar o dia
      if (falhouAntes) {
        termo++; pagina = 1; falhouAntes = false;
        if (termo >= TERMOS.length) fim = true;
        ultimo = "200 (pulou o termo anterior apos erro " + ultimo + ")";
      }
      await salvarProgresso();
      break;
    }
    const b = await r.json().catch(() => ({}));
    const itens: any[] = b.items || b.itens || [];
    lidas += itens.length;
    feitas++;

    const linhas: any[] = [];
    for (const x of itens) {
      const texto = String(pega(x, "texto") || "");
      const orgao = pega(x, "nomeOrgao", "nome_orgao");
      const classe = pega(x, "nomeClasse", "nome_classe");
      const tipo = pega(x, "tipoDocumento", "tipo_documento");
      const cabeca = [orgao, classe].join(" ");
      if (EXCLUI.test(cabeca)) continue;
      const t = limpa(texto);
      if (!TEMA.test(t) || !PARTE.test(t) || !DISPOSITIVO.test(t)) continue;
      const processo = pega(x, "numeroprocessocommascara", "numero_processo", "numeroProcesso");
      const trecho = trechoDispositivo(t);
      const chave = await sha("uf|" + processo + "|" + trecho.replace(/\s+/g, " ").slice(0, 400));
      if (vistos.has(chave)) continue;
      vistos.add(chave);
      candidatas++;
      // a coleta bancaria principal ja pode ter gravado a mesma decisao (outra intimacao do mesmo ato)
      if (!body.teste) {
        const { data: ja } = await db.from("decisoes").select("id").eq("numero_processo", processo).eq("data_disponibilizacao", String(pega(x, "data_disponibilizacao", "datadisponibilizacao") || data).slice(0, 10)).eq("radar", "bancario").limit(1);
        if (ja && ja.length) continue;
      }
      if (body.teste) { if (amostras.length < 5) amostras.push({ processo, orgao, classe, tipo, trecho: trecho.slice(0, 300), mag: magistrado(texto) }); continue; }
      linhas.push({
        radar: "bancario", djen_id: pega(x, "id"), tribunal, numero_processo: processo,
        data_disponibilizacao: String(pega(x, "data_disponibilizacao", "datadisponibilizacao") || data).slice(0, 10),
        orgao_id: await orgaoId(orgao), magistrado_id: await magistradoId(magistrado(texto)),
        tipo_documento: tipo, classe, trecho, texto: t.length > 14000 ? t.slice(0, 5000) + "\n[...]\n" + t.slice(-9000) : t, link: pega(x, "link"), chave, ficha_status: "fila_uf",
      });
    }
    if (gravar && linhas.length) {
      const { error } = await db.from("decisoes").upsert(linhas, { onConflict: "chave", ignoreDuplicates: true });
      if (error) {
        for (const l of linhas) {
          const { error: e2 } = await db.from("decisoes").upsert(l, { onConflict: "chave", ignoreDuplicates: true });
          if (!e2) gravadas++;
        }
      } else gravadas += linhas.length;
    }
    if (body.teste && feitas === 1) amostras.unshift({ campos: Object.keys(itens[0] || {}) });
    pagina++;
    // acabou este termo (ou bateu o teto de 10 mil itens da API): passa para o proximo termo do mesmo dia
    if (itens.length < 100 || pagina > 100) {
      termo++; pagina = 1;
      if (termo >= TERMOS.length) fim = true;
    }
    await salvarProgresso();
    if (fim) break;
  }

  return { tribunal, data, termo, paginas: feitas, proxima_pagina: pagina, concluido: fim, lidas, candidatas, gravadas, status: ultimo, amostras };
}
