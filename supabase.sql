-- Amigo Secreto by Florece: pega esto en Supabase > SQL Editor > New query, y toca "Run".
create table if not exists amigo_docs (
  id text primary key,
  data jsonb not null,
  version integer not null default 1,
  updated_at timestamptz not null default now()
);
-- Nadie puede leer ni escribir esta tabla desde afuera: solo el servidor de la app (con la clave secreta).
alter table amigo_docs enable row level security;
