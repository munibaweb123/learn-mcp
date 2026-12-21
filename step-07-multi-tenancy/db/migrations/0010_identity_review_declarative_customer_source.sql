-- Declarative customer-only protection for review-case sources.
--
-- 0005's trigger checked identity_sources in a separate statement before the
-- foreign key ran. A concurrently inserted product source could therefore be
-- invisible to the trigger and visible to the key check. The composite key
-- below includes the parent's actual entity_type, so a product source can
-- never satisfy a customer reference, regardless of timing.
--
-- 0005 and 0009 are applied and must not be edited; this is the forward fix.

-- Fail closed before changing the child table if history already contains a
-- membership that the new key could not validate.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM identity.review_case_sources r
    JOIN identity.identity_sources s
      ON s.org_id = r.org_id
     AND s.source_id = r.source_id
    WHERE s.entity_type <> 'customer'
  ) THEN
    RAISE EXCEPTION
      'cannot install customer-only foreign key: a review case references a non-customer source';
  END IF;
END;
$$;

-- The parent key (org_id, source_id, entity_type) is created by 0006, which
-- runs first and needs it for review_decision_sources. Reuse it here.

-- The child always claims "customer". A CHECK alone would be a claim; the
-- composite foreign key is what verifies it against the parent row.
ALTER TABLE identity.review_case_sources
  ADD COLUMN entity_type TEXT NOT NULL DEFAULT 'customer';

ALTER TABLE identity.review_case_sources
  ADD CONSTRAINT review_case_sources_entity_type_check
  CHECK (entity_type = 'customer');

ALTER TABLE identity.review_case_sources
  ADD CONSTRAINT review_case_sources_customer_source_fk
  FOREIGN KEY (org_id, source_id, entity_type)
  REFERENCES identity.identity_sources (org_id, source_id, entity_type);

COMMENT ON COLUMN identity.review_case_sources.entity_type IS
  'Always customer. The composite foreign key proves the referenced source is a customer source.';

-- The new key already implies the old (org_id, source_id) reference. Keeping
-- both would only make the reported constraint name ambiguous.
ALTER TABLE identity.review_case_sources
  DROP CONSTRAINT review_case_sources_source_fk;

-- The trigger and its function are now redundant: the foreign key is the
-- single, race-free source of truth. 0009 remains in migration history.
DROP TRIGGER review_case_sources_customer_only
  ON identity.review_case_sources;

DROP FUNCTION identity.review_case_sources_customer_only();
