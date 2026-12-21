-- Remove the default PUBLIC EXECUTE from application functions.
--
-- Trigger firing does not require the invoking role to hold EXECUTE on the
-- trigger function, so integrity behavior is preserved. No role is granted
-- here: a future role that genuinely needs a direct call must receive a
-- reviewed, function-specific EXECUTE grant in its own migration.
--
-- Note: sales.assert_source_line_disposition and
-- sales.assert_staging_line_disposition call check_source_line_disposition
-- internally. That nested call runs as the invoking user, so a future
-- non-owner writer (for example mcp_connector with create_order) would need
-- EXECUTE on it. There is no approved non-owner write path today; that
-- decision belongs to the phase that adds one.

REVOKE EXECUTE ON FUNCTION identity.idempotency_keys_transition_guard() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.identity_sources_immutable() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION identity.review_history_append_only() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION sales.assert_idempotency_final() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION sales.assert_order_item_origin() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION sales.assert_staging_line_disposition() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION sales.check_source_line_disposition(text, bigint) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION sales.idempotency_keys_transition_guard() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION sales.orders_origin_immutable() FROM PUBLIC;
