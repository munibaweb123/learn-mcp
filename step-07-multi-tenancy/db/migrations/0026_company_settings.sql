-- Initialization belongs to the migration operator, never the connector.
CREATE TABLE sales.company_settings (
  org_id text PRIMARY KEY CHECK (org_id <> '' AND org_id !~ '[[:space:]:]'),
  currency text NOT NULL CHECK (currency = ANY (string_to_array(
    'AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XCG XDR XOF XPF XSU YER ZAR ZMW ZWG ZWL', ' '))),
  timezone text NOT NULL CHECK (length(timezone) BETWEEN 1 AND 64),
  fiscal_year_start text NOT NULL DEFAULT '01-01' CHECK (
    fiscal_year_start ~ '^((0[1-9]|1[012])-(0[1-9]|1[0-9]|2[0-8])|(0[13-9]|1[012])-(29|30)|(0[13578]|1[02])-31)$'
  ),
  sales_threshold numeric NOT NULL DEFAULT 0.00 CHECK (
    sales_threshold >= 0 AND sales_threshold < 10000000000000000 AND scale(sales_threshold) <= 2
  ),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION sales.validate_company_settings() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_timezone_names WHERE lower(name) = lower(NEW.timezone)) THEN
    RAISE EXCEPTION 'Unknown timezone' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION sales.validate_company_settings() FROM PUBLIC;
CREATE TRIGGER validate_company_settings BEFORE INSERT OR UPDATE ON sales.company_settings
FOR EACH ROW EXECUTE FUNCTION sales.validate_company_settings();

ALTER TABLE sales.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_settings ON sales.company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE ALL ON sales.company_settings FROM PUBLIC, mcp_connector;
GRANT SELECT (org_id, currency, timezone, fiscal_year_start, sales_threshold),
      UPDATE (currency, timezone, fiscal_year_start, sales_threshold)
ON sales.company_settings TO mcp_connector;
