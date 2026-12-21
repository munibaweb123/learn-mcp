-- Company-scoped idempotency for sales tools. The raw client key is never
-- stored, only its SHA-256 digest, and a reservation lives in the same
-- transaction as the work it protects.

CREATE TABLE sales.idempotency_keys (
  org_id TEXT NOT NULL,
  key_digest TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  operation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'in_progress',
  order_id TEXT,
  response JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,

  CONSTRAINT idempotency_keys_pkey PRIMARY KEY (org_id, key_digest),

  CONSTRAINT idempotency_keys_order_fk
    FOREIGN KEY (org_id, order_id)
    REFERENCES sales.orders (org_id, order_id),

  CONSTRAINT idempotency_keys_key_digest_check
    CHECK (key_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT idempotency_keys_request_hash_check
    CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT idempotency_keys_operation_check
    CHECK (operation IN ('create_order')),
  CONSTRAINT idempotency_keys_status_check
    CHECK (status IN ('in_progress', 'succeeded', 'rejected')),
  CONSTRAINT idempotency_keys_state_check CHECK (
    (status = 'in_progress'
      AND completed_at IS NULL
      AND response IS NULL
      AND order_id IS NULL)
    OR (status = 'succeeded'
      AND completed_at IS NOT NULL
      AND response IS NOT NULL
      AND order_id IS NOT NULL)
    OR (status = 'rejected'
      AND completed_at IS NOT NULL
      AND response IS NOT NULL
      AND order_id IS NULL)
  )
);

CREATE INDEX idempotency_keys_order_idx
  ON sales.idempotency_keys (org_id, order_id);

-- A reservation may not stay in_progress at commit. A failed order
-- transaction rolls the reservation back with it, so nothing is reserved
-- permanently.
CREATE FUNCTION sales.assert_idempotency_final()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  v_status text;
BEGIN
  SELECT k.status INTO v_status
  FROM sales.idempotency_keys k
  WHERE k.org_id = NEW.org_id AND k.key_digest = NEW.key_digest;

  IF v_status IS NULL THEN
    RAISE EXCEPTION 'idempotency reservation disappeared before commit'
      USING ERRCODE = '23514';
  END IF;

  IF v_status = 'in_progress' THEN
    RAISE EXCEPTION 'idempotency reservation is still in_progress at commit'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER idempotency_keys_final_at_commit
  AFTER INSERT OR UPDATE ON sales.idempotency_keys
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION sales.assert_idempotency_final();

-- Records are permanent: a reservation starts in_progress, may move once to a
-- final state, and can never be deleted or have its identity fields changed.
-- The table CHECK validates the final payload shape; this guard validates the
-- transition itself.
CREATE FUNCTION sales.idempotency_keys_transition_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'in_progress' THEN
      RAISE EXCEPTION 'an idempotency reservation must start as in_progress'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'idempotency records are immutable; deletes are not allowed'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status <> 'in_progress' THEN
    RAISE EXCEPTION 'a completed idempotency record cannot change'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status NOT IN ('succeeded', 'rejected') THEN
    RAISE EXCEPTION 'an idempotency reservation must move from in_progress to a final state'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.org_id <> OLD.org_id
     OR NEW.key_digest <> OLD.key_digest
     OR NEW.operation <> OLD.operation
     OR NEW.request_hash <> OLD.request_hash
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'an idempotency reservation cannot change its key, operation, request hash or creation time'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER idempotency_keys_transition_guard
  BEFORE INSERT OR UPDATE OR DELETE ON sales.idempotency_keys
  FOR EACH ROW
  EXECUTE FUNCTION sales.idempotency_keys_transition_guard();
