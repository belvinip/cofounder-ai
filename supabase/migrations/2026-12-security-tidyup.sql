-- Applied 31 Dec 2026 (security_tidyup_internal_functions)
-- Internal routines that only fire automatically (triggers) should not be callable from the app API.
-- Triggers keep working: Postgres doesn't check EXECUTE when a trigger fires.
revoke execute on function public.referrals_guard() from public, anon, authenticated;
revoke execute on function public.referrals_log() from public, anon, authenticated;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
revoke execute on function public.rls_auto_enable() from public, anon, authenticated;

-- Pin the search path on two older routines (same behaviour, safer)
alter function public.handle_new_user() set search_path = public;
alter function public.is_current_user_admin() set search_path = public;
