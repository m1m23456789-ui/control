-- منصة كنترول المشكاة: إعداد قاعدة البيانات والصلاحيات
-- الصق هذا الملف كاملًا في SQL Editor داخل Supabase ثم اضغط Run مرة واحدة.
-- يمكن تشغيله مرة أخرى دون أن تُحذف البيانات المسجلة.

create schema if not exists private;

-- 1) الحسابات الأربعة ودور كل منها
create table if not exists private.accounts (
  email text primary key,
  role  text not null check (role in ('admin','sec','mid','view'))
);
insert into private.accounts (email, role) values
  ('admin@mishkat.local',    'admin'),  -- المدير: يعدل المرحلتين
  ('thanawi@mishkat.local',  'sec'),    -- محرر الثانوي فقط
  ('mutawasit@mishkat.local','mid'),    -- محرر المتوسط فقط
  ('view@mishkat.local',     'view')    -- عرض فقط بكلمة مرور (اختياري، لأن الرابط يفتح العرض مباشرة)
on conflict (email) do nothing;

-- 2) ما يراه حساب العرض view من بيانات الطلاب. لا يسري على من يفتح الرابط بلا دخول، فهو لا يراها أبدًا:
--    none  لا شيء
--    names الأسماء وأرقام الجلوس دون كشوف المناداة
--    all   كل شيء
create table if not exists private.settings (key text primary key, value text not null);
insert into private.settings (key, value) values ('viewer_students', 'none') on conflict (key) do nothing;
-- العرض لكل من يفتح الرابط دون اسم مستخدم: on مفتوح، off يتطلب الدخول
insert into private.settings (key, value) values ('open_view', 'on') on conflict (key) do nothing;

-- 3) السجلات
create table if not exists public.docs (
  col        text not null check (col in ('exams','committees','students','handins','submits','files','events')),
  id         text not null check (length(id) between 1 and 120),
  stage      text not null check (stage in ('mid','sec','both')),
  data       jsonb not null,
  deleted    boolean not null default false,
  v          integer not null default 1,
  updated_at timestamptz not null default clock_timestamp(),
  updated_by text,
  primary key (col, id)
);
create index if not exists docs_updated on public.docs (updated_at);
create index if not exists docs_asset on public.docs ((data->>'asset')) where col = 'files';

-- 4) دوال الصلاحيات
create or replace function public.my_role() returns text
language sql stable security definer set search_path = '' as $$
  select case when (select auth.uid()) is null
    then (select 'view' from private.settings where key = 'open_view' and value = 'on')
    else (select a.role from auth.users u join private.accounts a on a.email = lower(u.email) where u.id = (select auth.uid()))
  end
$$;

create or replace function private.viewer_level() returns text
language sql stable security definer set search_path = '' as $$
  select case when (select auth.uid()) is null then 'none'
    else coalesce((select value from private.settings where key = 'viewer_students'), 'none') end
$$;

create or replace function private.can_read(r text, c text, s text, d jsonb) returns boolean
language sql stable security definer set search_path = '' as $$
  select case
    when r is null then false
    when r = 'admin' then true
    when r in ('mid','sec') and s in (r, 'both') then true
    when c = 'students' then r = 'view' and private.viewer_level() in ('names','all')
    when c = 'files' and d->>'cat' = 'كشوف المناداة' then r = 'view' and private.viewer_level() = 'all'
    when c = 'files' and d->>'hide' is not null and d->>'hide' <> '' then d->>'hide' = '0'
    when c = 'files' and d->>'cat' = 'نماذج الاختبارات' then false
    else true end
$$;

create or replace function private.can_write(r text, c text, s text, d jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(r = 'admin' or (r in ('mid','sec') and s = r
    and (c <> 'files' or d->>'asset' is null or split_part(d->>'asset', '/', 1) = r)), false)
$$;

-- 5) ختم كل تعديل بوقته وصاحبه
create or replace function private.stamp() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.stage := coalesce(new.data->>'stage', '');
  new.updated_at := clock_timestamp();
  new.updated_by := case when (select auth.uid()) is not null then public.my_role() end;
  if tg_op = 'UPDATE' then new.v := old.v + 1; else new.v := 1; end if;
  return new;
end $$;
drop trigger if exists docs_stamp on public.docs;
create trigger docs_stamp before insert or update on public.docs for each row execute function private.stamp();

alter table public.docs enable row level security;
drop policy if exists docs_read on public.docs;
drop policy if exists docs_add  on public.docs;
drop policy if exists docs_edit on public.docs;
create policy docs_read on public.docs for select to anon, authenticated
  using (private.can_read((select public.my_role()), col, stage, data));
create policy docs_add on public.docs for insert to authenticated
  with check (private.can_write((select public.my_role()), col, stage, data));
create policy docs_edit on public.docs for update to authenticated
  using (private.can_write((select public.my_role()), col, stage, data))
  with check (private.can_write((select public.my_role()), col, stage, data));

-- 6) الحفظ مع رفض الكتابة فوق تعديل أحدث من جهاز آخر
create or replace function public.save_doc(p_col text, p_id text, p_data jsonb, p_v integer) returns public.docs
language plpgsql security invoker set search_path = '' as $$
declare r public.docs; cur public.docs;
begin
  select * into cur from public.docs where col = p_col and id = p_id;
  if not found then
    if p_data is null then return null; end if;
    insert into public.docs (col, id, stage, data) values (p_col, p_id, p_data->>'stage', p_data) returning * into r;
    return r;
  end if;
  if p_v is not null and p_v <> cur.v then raise exception 'conflict' using errcode = 'P0409'; end if;
  update public.docs set data = coalesce(p_data, data), deleted = (p_data is null)
    where col = p_col and id = p_id and v = cur.v returning * into r;
  if not found then
    if private.can_write(public.my_role(), cur.col, cur.stage, cur.data) then
      raise exception 'conflict' using errcode = 'P0409';
    end if;
    raise exception 'denied' using errcode = '42501';
  end if;
  return r;
end $$;

-- anon هو من يفتح الرابط بلا دخول: قراءة فقط، ولا يملك أي صلاحية حفظ
grant usage on schema private to anon, authenticated;
revoke all on all tables in schema private from anon, authenticated;
revoke all on all functions in schema private from public, anon;
grant execute on function private.can_read(text,text,text,jsonb) to anon, authenticated;
grant execute on function private.can_write(text,text,text,jsonb) to authenticated;
revoke all on public.docs from anon, authenticated;
grant select on public.docs to anon, authenticated;
grant insert, update on public.docs to authenticated;
revoke all on function public.my_role(), public.save_doc(text,text,jsonb,integer) from public, anon;
grant execute on function public.my_role() to anon, authenticated;
grant execute on function public.save_doc(text,text,jsonb,integer) to authenticated;

-- 7) مخزن الملفات: خاص، ولا يُفتح ملف إلا لمن يحق له رؤية سجله
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('files', 'files', false, 52428800, array['application/pdf','image/png','image/jpeg','image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

create or replace function private.can_read_file(n text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(public.my_role() = 'admin' or public.my_role() = split_part(n, '/', 1) or exists (
    select 1 from public.docs d where d.col = 'files' and not d.deleted and d.data->>'asset' = n
      and private.can_read(public.my_role(), d.col, d.stage, d.data)), false)
$$;
create or replace function private.can_write_file(n text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(public.my_role() = 'admin' or (public.my_role() in ('mid','sec') and public.my_role() = split_part(n, '/', 1)), false)
$$;
revoke all on function private.can_read_file(text), private.can_write_file(text) from public, anon;
grant execute on function private.can_read_file(text) to anon, authenticated;
grant execute on function private.can_write_file(text) to authenticated;

drop policy if exists control_read   on storage.objects;
drop policy if exists control_add    on storage.objects;
drop policy if exists control_edit   on storage.objects;
drop policy if exists control_delete on storage.objects;
create policy control_read   on storage.objects for select to anon, authenticated using (bucket_id = 'files' and private.can_read_file(name));
create policy control_add    on storage.objects for insert to authenticated with check (bucket_id = 'files' and private.can_write_file(name));
create policy control_edit   on storage.objects for update to authenticated using (bucket_id = 'files' and private.can_write_file(name)) with check (bucket_id = 'files' and private.can_write_file(name));
create policy control_delete on storage.objects for delete to authenticated using (bucket_id = 'files' and private.can_write_file(name));

-- 8) حساب العرض مشترك بين كثيرين: لا يستطيع أحد منهم تغيير كلمة مروره أو بريده.
--    لتغييرها احذف المستخدم من Authentication ثم أضفه من جديد بالاسم نفسه.
create or replace function private.lock_viewer() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from private.accounts where email = lower(old.email) and role = 'view')
     and (new.email is distinct from old.email
       or (coalesce(old.encrypted_password,'') <> '' and new.encrypted_password is distinct from old.encrypted_password)) then
    raise exception 'viewer account is locked';
  end if;
  return new;
end $$;
revoke all on function private.lock_viewer(), private.stamp(), private.viewer_level() from public, anon, authenticated;
drop trigger if exists control_lock_viewer on auth.users;
create trigger control_lock_viewer before update on auth.users for each row execute function private.lock_viewer();

select 'تم الإعداد بنجاح' as "النتيجة";
