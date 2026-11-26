-- APOLOPRIMER: arreglo de seguridad de las salas (ejecutar una vez en Supabase > SQL Editor).
-- Antes: cualquier usuario podía listar TODAS las salas y sus códigos.
-- Después: cada usuario solo ve sus propias salas; para entrar a otra hay que saber el código.

drop policy if exists "authenticated can find active rooms" on public.rooms;
drop policy if exists "owner reads own rooms" on public.rooms;
create policy "owner reads own rooms" on public.rooms
  for select to authenticated using (owner_id = auth.uid());

-- La búsqueda por código pasa a SECURITY DEFINER: encuentra la sala exacta sin abrir la tabla entera.
create or replace function public.find_room_by_code(p_code text)
returns table (id uuid, code text, name text, owner_id uuid, active boolean, created_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select r.id, r.code, r.name, r.owner_id, r.active, r.created_at
  from public.rooms as r
  where length(trim(p_code)) >= 4
    and upper(regexp_replace(r.code, '[^A-Za-z0-9]', '', 'g')) =
        upper(regexp_replace(trim(p_code), '[^A-Za-z0-9]', '', 'g'))
    and r.active = true
  limit 1;
$$;

revoke all on function public.find_room_by_code(text) from public;
grant execute on function public.find_room_by_code(text) to authenticated;
