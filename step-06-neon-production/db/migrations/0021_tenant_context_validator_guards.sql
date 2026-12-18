-- Tenant-context guards for every deferred integrity validator.
--
-- Under RLS, a validator that queries tenant rows can see nothing when
-- app.tenant_id is missing or belongs to another company, and can then pass
-- without checking anything. Every table that carries a deferred validator
-- gets a deferred guard that compares the transaction's tenant with the row's
-- org_id at COMMIT, so no validator can pass vacuously for another tenant.
--
-- This adds new functions and triggers only. It never replaces, drops or
-- weakens an existing validator.

CREATE FUNCTION identity.assert_tenant_context(p_org_id text)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  -- IS DISTINCT FROM makes both a missing setting (NULL) and a different
  -- company fail.
  IF p_org_id IS NULL
     OR current_setting('app.tenant_id', true) IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'tenant context is missing or does not match the row being validated'
      USING ERRCODE = '23514';
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION identity.assert_tenant_context(text) FROM PUBLIC;

CREATE FUNCTION identity.assert_commit_tenant_context()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  -- INSERT/UPDATE validate the new row; UPDATE/DELETE validate the old row.
  -- An UPDATE that changes org_id must satisfy both.
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM identity.assert_tenant_context(NEW.org_id);
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM identity.assert_tenant_context(OLD.org_id);
  END IF;

  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION identity.assert_commit_tenant_context() FROM PUBLIC;

-- One guard per table that has a deferred constraint trigger.
CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON staging.sales_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON staging.sales_line_products
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON sales_2nf.order_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON identity.idempotency_keys
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON identity.review_decisions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON identity.review_cases
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON identity.review_case_state
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON identity.customer_resolutions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON identity.review_decision_cases
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON identity.review_decision_residuals
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON identity.review_open_case_sources
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON identity.review_case_sources
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON sales.source_line_registry
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON sales.order_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON sales.unallocated_order_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();

CREATE CONSTRAINT TRIGGER tenant_context_guard
  AFTER INSERT OR UPDATE OR DELETE ON sales.idempotency_keys
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.assert_commit_tenant_context();
