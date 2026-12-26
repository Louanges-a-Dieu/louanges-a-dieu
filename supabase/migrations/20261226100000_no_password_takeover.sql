-- Connexion sans mot de passe (Q-13) : prise de contrôle d'un compte par
-- inscription anticipée (revue de sécurité du 2026-12-26).
--
-- Les applications n'utilisent que le code reçu par e-mail, mais l'API d'Auth
-- accepte aussi « adresse + mot de passe ». Un tiers pouvait inscrire l'adresse
-- d'une autre personne avec SON mot de passe ; quand cette personne se
-- connectait ensuite avec son code, l'adresse était confirmée et le mot de
-- passe du tiers ouvrait le compte.
--
-- Règle : un mot de passe choisi AVANT la preuve de possession de l'adresse
-- est effacé au moment où l'adresse est confirmée.
create function private.drop_unproven_password()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.encrypted_password := null;
  return new;
end;
$$;
revoke all on function private.drop_unproven_password() from public, anon, authenticated;

create trigger drop_unproven_password
  before update on auth.users
  for each row
  when (old.email_confirmed_at is null and new.email_confirmed_at is not null)
  execute function private.drop_unproven_password();

-- Comptes existants : aucun écran ne permet de choisir ni d'utiliser un mot de
-- passe. Ceux qui restent (provisoires, ou posés par un tiers) sont effacés.
update auth.users set encrypted_password = null where encrypted_password is not null;
