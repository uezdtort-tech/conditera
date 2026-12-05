-- 0137_align_legacy_escrow_scheduler.sql
-- Keep the legacy escrow_accounts scheduler consistent with the canonical
-- order-level money state: schedule only after COMPLETED, with the same
-- 24-hour hold as /api/cron/escrow-release.

BEGIN;

CREATE OR REPLACE FUNCTION public.release_escrow_after_delivery()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status = 'COMPLETED'
     AND OLD.status IS DISTINCT FROM NEW.status
     AND NEW.payment_status = 'escrow' THEN
    UPDATE public.escrow_accounts
       SET release_scheduled_at = NOW() + INTERVAL '24 hours',
           updated_at = NOW()
     WHERE order_id = NEW.id
       AND status = 'held';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.release_escrow_after_delivery()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_escrow_after_delivery()
  TO service_role;

COMMENT ON FUNCTION public.release_escrow_after_delivery() IS
  'Trigger-only legacy scheduler. Schedules escrow_accounts for 24 hours only after order completion while order payment_status remains escrow. Actual credit is performed atomically by release_escrow_order.';

COMMENT ON COLUMN public.payments.amount IS
  'Сумма платежа в целых рублях; провайдеру передаётся wire-сумма в копейках.';
COMMENT ON COLUMN public.payments.refund_amount IS
  'Суммарная величина возвратов в целых рублях.';
COMMENT ON COLUMN public.refunds.amount IS
  'Сумма возврата в целых рублях.';
COMMENT ON COLUMN public.payouts.amount IS
  'Сумма legacy-выплаты в целых рублях.';
COMMENT ON COLUMN public.payouts.fee_amount IS
  'Комиссия провайдера legacy-выплаты в целых рублях.';
COMMENT ON COLUMN public.payouts.net_amount IS
  'Сумма legacy-выплаты к перечислению в целых рублях.';
COMMENT ON COLUMN public.orders.total IS
  'Итог заказа в целых рублях: subtotal + delivery_cost - discount.';

COMMIT;
