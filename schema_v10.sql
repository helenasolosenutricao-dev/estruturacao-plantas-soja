-- v10: talhões — cada linha de fazendas passa a ser fazenda + talhão
alter table public.fazendas add column if not exists talhao text;

do $$
declare c text;
begin
  for c in select conname from pg_constraint
           where conrelid = 'public.fazendas'::regclass and contype = 'u' loop
    execute format('alter table public.fazendas drop constraint %I', c);
  end loop;
end $$;
create unique index if not exists fazendas_produtor_nome_talhao_key
  on public.fazendas (produtor_id, nome, coalesce(talhao, ''));

create or replace function public.importar_plantas(linhas jsonb) returns integer
language plpgsql security invoker set search_path = public as $$
declare r jsonb; v_faz uuid; v_tr smallint; v_dae smallint; v_emerg date; n integer := 0;
begin
  if public.papel_atual() is null or public.papel_atual() not in ('admin','avaliador') then
    raise exception 'Seu usuário não tem permissão para enviar dados';
  end if;
  for r in select * from jsonb_array_elements(linhas) loop
    n := n + 1;
    v_faz := null;
    select f.id, f.data_emergencia into v_faz, v_emerg
      from fazendas f join produtores p on p.id = f.produtor_id
     where lower(trim(p.nome)) = lower(trim(r->>'Produtor'))
       and lower(trim(f.nome)) = lower(trim(r->>'Fazenda'))
       and lower(coalesce(trim(f.talhao), '')) = lower(coalesce(trim(r->>'Talhao'), ''));
    if v_faz is null then
      raise exception 'Linha %: fazenda "%" talhão "%" do produtor "%" não está cadastrada', n + 1, r->>'Fazenda', coalesce(r->>'Talhao',''), r->>'Produtor';
    end if;
    v_tr := null;
    select id into v_tr from tratamentos where lower(replace(nome,' ','')) = lower(replace(r->>'Tratamento',' ',''));
    if v_tr is null then raise exception 'Linha %: tratamento desconhecido "%"', n + 1, r->>'Tratamento'; end if;
    v_dae := nullif(r->>'DAE','')::smallint;
    if v_dae is null and v_emerg is not null and nullif(r->>'Data','') is not null then
      v_dae := ((r->>'Data')::date - v_emerg);
    end if;
    insert into plantas(fazenda_id, tratamento_id, estadio, data, dae, ponto, planta, altura_cm, estande_pl_m, observacoes)
    values (v_faz, v_tr, upper(trim(r->>'Estadio')), nullif(r->>'Data','')::date, v_dae,
            coalesce(nullif(r->>'Ponto','')::smallint, 1), (r->>'Planta')::smallint,
            nullif(r->>'Altura_cm','')::numeric, nullif(r->>'Estande_pl_m','')::numeric, nullif(r->>'Observacoes',''))
    on conflict (fazenda_id, tratamento_id, estadio, ponto, planta) do update set
      data = excluded.data, dae = excluded.dae, altura_cm = excluded.altura_cm,
      estande_pl_m = excluded.estande_pl_m, observacoes = excluded.observacoes,
      enviado_por = auth.uid(), atualizado_em = now();
  end loop;
  return n;
end $$;
grant execute on function public.importar_plantas(jsonb) to authenticated;
