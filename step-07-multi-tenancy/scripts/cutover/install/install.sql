CREATE TRIGGER cutover_organization_insert BEFORE INSERT ON organization
WHEN NEW.currency IS NOT 'PKR' OR NEW.timezone IS NOT 'Asia/Karachi'
  OR EXISTS (SELECT 1 FROM tenants WHERE org_id=NEW.id)
  OR EXISTS (SELECT 1 FROM organization
    WHERE id=NEW.id OR slug=NEW.slug OR rowid=NEW.rowid
       OR (NEW.isPersonal=1 AND isPersonal=1 AND personalOwnerId=NEW.personalOwnerId))
BEGIN
  SELECT RAISE(ABORT,'cutover freeze');
END;
CREATE TRIGGER cutover_organization_update BEFORE UPDATE ON organization
BEGIN
  SELECT RAISE(ABORT,'cutover freeze');
END;
CREATE TRIGGER cutover_organization_delete BEFORE DELETE ON organization
BEGIN
  SELECT RAISE(ABORT,'cutover freeze');
END;
CREATE TRIGGER cutover_tenants_insert BEFORE INSERT ON tenants
BEGIN
  SELECT RAISE(ABORT,'cutover freeze');
END;
CREATE TRIGGER cutover_tenants_update BEFORE UPDATE ON tenants
BEGIN
  SELECT RAISE(ABORT,'cutover freeze');
END;
CREATE TRIGGER cutover_tenants_delete BEFORE DELETE ON tenants
BEGIN
  SELECT RAISE(ABORT,'cutover freeze');
END;
