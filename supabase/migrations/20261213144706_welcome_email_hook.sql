create extension if not exists pg_net with schema extensions;

create function public.notify_welcome_email() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url    text;
  v_secret text;
begin
  select decrypted_secret into v_url
    from vault.decrypted_secrets where name = 'n8n_welcome_url';
  select decrypted_secret into v_secret
    from vault.decrypted_secrets where name = 'n8n_welcome_secret';

  if v_url is null or v_secret is null or new.email is null then
    return new;
  end if;

  perform net.http_post(
    url     := v_url,
    body    := jsonb_build_object('type', 'confirmed', 'record', jsonb_build_object('email', new.email)),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-byg-secret', v_secret)
  );
  return new;
exception when others then
  return new;
end;
$$;

revoke all on function public.notify_welcome_email() from public, anon, authenticated;

create trigger welcome_email_on_insert
  after insert on auth.users
  for each row
  when (new.email_confirmed_at is not null)
  execute function public.notify_welcome_email();

create trigger welcome_email_on_confirm
  after update of email_confirmed_at on auth.users
  for each row
  when (old.email_confirmed_at is null and new.email_confirmed_at is not null)
  execute function public.notify_welcome_email();
