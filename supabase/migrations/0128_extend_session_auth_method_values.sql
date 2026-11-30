-- Keep the database constraint aligned with the registered session methods.
ALTER TABLE public.user_sessions
  DROP CONSTRAINT IF EXISTS user_sessions_auth_method_check;

ALTER TABLE public.user_sessions
  ADD CONSTRAINT user_sessions_auth_method_check
  CHECK (auth_method IN (
    'password',
    'oauth',
    'two_factor',
    'registration',
    'magic_link',
    'password_recovery',
    'dev'
  ));
