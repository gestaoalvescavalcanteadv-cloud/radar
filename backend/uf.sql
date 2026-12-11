-- LitigaRadar: radar bancário de outros estados (TJGO e TJSP), últimos 60 dias, dentro do teto diário de US$ 5
-- Coleta: djen-coleta-uf (busca termo a termo; grava radar='bancario', ficha_status='fila_uf'); leitura: radar-ficha-uf.
create table if not exists public.coleta_progresso_uf (
  tribunal text not null, data date not null, termo integer default 0, proxima_pagina integer default 1, concluido boolean default false,
  lidas integer default 0, gravadas integer default 0, ultimo_status text, atualizado_em timestamptz default now(),
  primary key (tribunal, data)
);
alter table public.coleta_progresso_uf enable row level security;
grant select, insert, update, delete on public.coleta_progresso_uf to service_role;
create index if not exists decisoes_fila_uf on public.decisoes (id) where ficha_status = 'fila_uf';
create index if not exists decisoes_radar_tribunal on public.decisoes (radar, tribunal);

-- placar e resumo passam a aceitar o tribunal (bancário sem tribunal = TJCE, como antes; saúde sem tribunal = todos)
drop function if exists public.radar_placar(text, text, text);
create or replace function public.radar_placar(p_dim text, p_tema text default null, p_radar text default 'bancario', p_tribunal text default null)
RETURNS TABLE(id bigint, nome text, tribunal text, total bigint, favoraveis bigint, contrarias bigint, pct_favoravel numeric,
  dano_moral bigint, dano_moral_medio numeric, temas jsonb, amostra_pequena boolean)
LANGUAGE sql STABLE SET search_path TO 'public' AS $function$
with p as (
  select coalesce(p_radar, 'bancario') radar,
         coalesce(p_tribunal, case when coalesce(p_radar, 'bancario') = 'bancario' then 'TJCE' end) trib
), b as (
  select (case when p_dim = 'orgaos' then d.orgao_id else d.magistrado_id end)::bigint as eid, d.tema, d.favoravel_consumidor,
    d.dano_moral_concedido, d.dano_moral_valor
  from decisoes d, p
  where d.ficha_status = 'ok' and coalesce(d.relevante, true) and d.confianca in ('alta','media')
    and d.radar = p.radar and (p.trib is null or d.tribunal = p.trib) and (p_tema is null or d.tema = p_tema)
), g as (
  select eid, count(*) total, count(*) filter (where favoravel_consumidor) fav, count(*) filter (where favoravel_consumidor = false) contra,
    count(*) filter (where dano_moral_concedido) dm, avg(dano_moral_valor) filter (where dano_moral_concedido and dano_moral_valor > 0) dmm
  from b where eid is not null group by eid
), t as (
  select eid, jsonb_object_agg(tema, n) temas
  from (select eid, coalesce(tema, 'Sem tema') tema, count(*) n from b where eid is not null group by 1, 2) x group by eid
), e as (
  select m.id::bigint eid, radar_nome_limpo(m.nome) nome, m.tribunal::text tribunal from magistrados m where p_dim <> 'orgaos' and radar_nome_ok(m.nome)
  union all
  select o.id::bigint, o.nome::text, o.tribunal::text from orgaos o where p_dim = 'orgaos'
)
select g.eid, e.nome, e.tribunal, g.total, g.fav, g.contra,
  case when g.fav + g.contra > 0 then round(100.0 * g.fav / (g.fav + g.contra), 1) end,
  g.dm, round(g.dmm), t.temas, (g.fav + g.contra) < 10
from g join t using (eid) join e using (eid) order by g.total desc
$function$;

drop function if exists public.radar_resumo(text);
create or replace function public.radar_resumo(p_radar text default 'bancario', p_tribunal text default null) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO 'public' AS $function$
with p as (
  select coalesce(p_radar, 'bancario') radar,
         coalesce(p_tribunal, case when coalesce(p_radar, 'bancario') = 'bancario' then 'TJCE' end) trib
), b as (
  select favoravel_consumidor, dano_moral_concedido, dano_moral_valor, magistrado_id, orgao_id, tema
  from decisoes d, p
  where d.ficha_status = 'ok' and coalesce(d.relevante, true) and d.confianca in ('alta','media')
    and d.radar = p.radar and (p.trib is null or d.tribunal = p.trib)
), a as (
  select count(*) decisoes, count(*) filter (where favoravel_consumidor) favoraveis, count(*) filter (where favoravel_consumidor = false) contrarias,
    round(100.0 * count(*) filter (where favoravel_consumidor) / nullif(count(*) filter (where favoravel_consumidor is not null), 0), 1) pct_favoravel,
    count(*) filter (where dano_moral_concedido) dano_moral_qtd,
    round(avg(dano_moral_valor) filter (where dano_moral_concedido and dano_moral_valor > 0)) dano_moral_medio,
    count(distinct magistrado_id) magistrados, count(distinct orgao_id) orgaos
  from b
), t as (
  select coalesce(tema, 'Sem tema') tema, count(*) total, count(*) filter (where favoravel_consumidor) favoraveis,
    count(*) filter (where favoravel_consumidor = false) contrarias
  from b group by 1
)
select jsonb_build_object(
  'radar', p.radar,
  'tribunal', coalesce(p.trib, 'TJCE e TRF5'),
  'decisoes', a.decisoes, 'favoraveis', a.favoraveis, 'contrarias', a.contrarias, 'pct_favoravel', a.pct_favoravel,
  'dano_moral_qtd', a.dano_moral_qtd, 'dano_moral_medio', a.dano_moral_medio, 'magistrados', a.magistrados, 'orgaos', a.orgaos,
  'pendentes_ficha', (case when p.radar = 'saude'
      then (select count(*) from decisoes where radar = 'saude' and ficha_status = 'fila_saude')
    when p.trib in ('TJGO', 'TJSP')
      then (select count(*) from decisoes where radar = 'bancario' and tribunal = p.trib and ficha_status = 'fila_uf')
    else (select count(*) from decisoes where radar = p.radar and ficha_status is null) end),
  'ultima_publicacao', (select max(data_disponibilizacao) from decisoes d where d.radar = p.radar and (p.trib is null or d.tribunal = p.trib)),
  'dias_coletados', case when p.radar = 'saude' then (select count(*) from coleta_progresso_saude where concluido)
                         when p.trib in ('TJGO', 'TJSP') then (select count(*) from coleta_progresso_uf c where c.tribunal = p.trib and c.concluido) end,
  'temas', (select coalesce(jsonb_agg(x order by x.total desc), '[]'::jsonb) from (select tema, total, favoraveis, contrarias from t) x)
) from a, p
$function$;

-- Coleta: o dia mais recente ainda não concluído dos últimos 60 dias, alternando TJGO e TJSP.
-- Para quando a fila de leitura passa de 20 mil (não deixa o banco inchar enquanto a IA não dá conta).
create or replace function public.radar_backfill_uf() returns text language plpgsql as $function$
declare alvo date; trib text; cmd text; fila bigint;
begin
  select count(*) into fila from decisoes where ficha_status = 'fila_uf';
  if fila > 20000 then return 'fila cheia (' || fila || '), coleta aguardando a leitura'; end if;
  select x.dt, x.tr into alvo, trib
  from (select dt::date dt, tr, ordem from generate_series(current_date - 60, current_date - 1, interval '1 day') dt,
        unnest(array['TJGO','TJSP']) with ordinality as u(tr, ordem)) x
  where not exists (select 1 from coleta_progresso_uf c where c.tribunal = x.tr and c.data = x.dt and c.concluido)
  order by x.dt desc, x.ordem
  limit 1;
  if alvo is null then return 'historico de GO e SP completo'; end if;
  if exists (select 1 from coleta_progresso_uf c where c.tribunal = trib and c.data = alvo and c.atualizado_em > now() - interval '2 minutes') then
    return 'aguardando ' || trib || ' ' || alvo;
  end if;
  cmd := (select command from cron.job where jobname = 'radar-coleta-tjce');
  cmd := regexp_replace(cmd, '/functions/v1/djen-coleta\y', '/functions/v1/djen-coleta-uf');
  cmd := replace(cmd, '{"tribunal":"TJCE","auto":true,"paginas":140}',
                 '{"tribunal":"' || trib || '","auto":true,"paginas":140,"data":"' || alvo || '"}');
  execute cmd;
  return 'coletando ' || trib || ' ' || alvo;
end $function$;

-- Leitura pela IA de GO e SP, dentro do mesmo teto diário de US$ 5
create or replace function public.radar_backfill_ficha_uf() returns text language plpgsql as $function$
declare gasto numeric; cmd text;
begin
  select coalesce(sum(custo_usd), 0) into gasto from ia_consumo
   where criado_em >= date_trunc('day', now() at time zone 'America/Fortaleza') at time zone 'America/Fortaleza';
  if gasto >= 5 then return 'teto diario atingido: US$ ' || round(gasto, 2); end if;
  if not exists (select 1 from decisoes where ficha_status = 'fila_uf') then return 'nada pendente'; end if;
  cmd := (select command from cron.job where jobname = 'radar-ficha-ia');
  cmd := regexp_replace(cmd, '/functions/v1/radar-ficha\y', '/functions/v1/radar-ficha-uf');
  execute cmd;
  return 'ficha uf disparada (gasto hoje US$ ' || round(gasto, 2) || ')';
end $function$;

-- agendamentos (mesmo ritmo dos temas extras)
select cron.schedule('radar-uf-coleta', '1-59/3 * * * *', 'select public.radar_backfill_uf()');
select cron.schedule('radar-uf-ficha', '4-59/5 * * * *', 'select public.radar_backfill_ficha_uf()');
