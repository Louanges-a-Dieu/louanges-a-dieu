-- Un mot de passe posé avant la confirmation de l'adresse ne survit pas à
-- cette confirmation (migration 0028).
begin;
create extension if not exists pgtap with schema extensions;
select plan(4);

insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at)
values
  ('16000000-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'victime@exemple.test', 'mot-de-passe-du-pirate', null),
  ('16000000-0000-4000-8000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'confirme@exemple.test', 'choisi-par-le-titulaire', now());

update auth.users set confirmation_sent_at = now()
 where id = '16000000-0000-4000-8000-000000000001';
select is(
  (select encrypted_password::text from auth.users where id = '16000000-0000-4000-8000-000000000001'),
  'mot-de-passe-du-pirate', 'avant confirmation : inchangé (la connexion est de toute façon refusée)');

update auth.users set email_confirmed_at = now()
 where id = '16000000-0000-4000-8000-000000000001';
select is(
  (select encrypted_password::text from auth.users where id = '16000000-0000-4000-8000-000000000001'),
  null, 'adresse confirmée : le mot de passe du tiers est effacé');

update auth.users set last_sign_in_at = now()
 where id = '16000000-0000-4000-8000-000000000002';
select is(
  (select encrypted_password::text from auth.users where id = '16000000-0000-4000-8000-000000000002'),
  'choisi-par-le-titulaire', 'compte déjà confirmé : non touché');

select ok(
  not has_function_privilege('authenticated', 'private.drop_unproven_password()', 'execute'),
  'fonction inaccessible par l''API');

select * from finish();
rollback;
