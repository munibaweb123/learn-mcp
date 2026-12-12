import { describe, expect, it } from "vitest";
import { createCustomerCandidateKey } from "../../scripts/lib/customer-candidate-key.ts";

const BASE_INPUT = {
  name: "  Ada Lovelace ",
  email: " Ada@Example.com ",
  city: " London ",
};

const BASE_CANONICAL =
  '["customer","customer-v1","ada lovelace","ada@example.com","london"]';

const BASE_HASH = "16a8673685ec0a2d3dbf0cfb75086d29b8081bea70e103190a69151b4209b787";

describe("customer candidate key", () => {
  it("is deterministic", () => {
    expect(createCustomerCandidateKey(BASE_INPUT)).toEqual(
      createCustomerCandidateKey(BASE_INPUT),
    );
  });

  it("uses fixed field order and an independently calculated hash", () => {
    const result = createCustomerCandidateKey(BASE_INPUT);

    expect(result.canonicalJson).toBe(BASE_CANONICAL);
    expect(result.candidateKey).toBe(BASE_HASH);
  });

  it("applies NFKC compatibility normalization", () => {
    const result = createCustomerCandidateKey({
      name: "Ａｄａ",
      email: "ＡＤＡ@Ｅｘａｍｐｌｅ.com",
      city: "Ｔｏｋｙｏ",
    });

    expect(result.canonicalJson).toBe(
      '["customer","customer-v1","ada","ada@example.com","tokyo"]',
    );
    expect(result.candidateKey).toBe(
      "3cce0d4a8e39b6d77dfc919a09d848d044adea26e743b99e442cfd500ad2ad98",
    );
  });

  it("replaces CR, LF, tabs, C1 controls, U+2028 and U+2029", () => {
    const result = createCustomerCandidateKey({
      name: "A\r\nB\tC\u0085D\u2028E\u2029F",
      email: null,
      city: " X  Y ",
    });

    expect(result.canonicalJson).toBe(
      '["customer","customer-v1","a b c d e f",null,"x y"]',
    );
    expect(result.candidateKey).toBe(
      "cd822ae0b197afe03f1962e032646ddfd0cc29f116686ed5ee72fb980ab82865",
    );
  });

  it("collapses repeated whitespace and trims", () => {
    expect(
      createCustomerCandidateKey({
        name: "  A   B  ",
        email: "",
        city: "\t Karachi \n",
      }).canonicalJson,
    ).toBe('["customer","customer-v1","a b",null,"karachi"]');
  });

  it("normalizes case for matching", () => {
    expect(
      createCustomerCandidateKey({
        name: "Ayesha KHAN",
        email: "USER@EXAMPLE.COM",
        city: "KARACHI",
      }).canonicalJson,
    ).toBe('["customer","customer-v1","ayesha khan","user@example.com","karachi"]');
  });

  it("preserves email dots and plus tags", () => {
    expect(
      createCustomerCandidateKey({
        name: "",
        email: " First.Last+tag@Example.COM ",
        city: "",
      }).canonicalJson,
    ).toBe('["customer","customer-v1",null,"first.last+tag@example.com",null]');
  });

  it("maps NULL, undefined, empty and whitespace-only values to null", () => {
    const result = createCustomerCandidateKey({
      name: null,
      email: undefined,
      city: "   ",
    });

    expect(result.canonicalJson).toBe('["customer","customer-v1",null,null,null]');
    expect(result.candidateKey).toBe(
      "c754c7da4ea21a961c7ff88895da3d332ffe8075b22b821905c2bfc51ff27aa4",
    );
  });

  it("preserves punctuation", () => {
    expect(
      createCustomerCandidateKey({
        name: "O'Neil-Smith, Jr.",
        email: "o.neil+orders@example.com",
        city: "St. John's",
      }).canonicalJson,
    ).toBe(
      '["customer","customer-v1","o\'neil-smith, jr.","o.neil+orders@example.com","st. john\'s"]',
    );
  });

  it("includes the version in canonical JSON", () => {
    expect(createCustomerCandidateKey(BASE_INPUT).canonicalJson).toContain(
      '"customer-v1"',
    );
  });

  it("produces different hashes for different normalized tuples", () => {
    const london = createCustomerCandidateKey(BASE_INPUT);
    const paris = createCustomerCandidateKey({ ...BASE_INPUT, city: " Paris " });

    expect(london.candidateKey).not.toBe(paris.candidateKey);
  });

  it("does not mutate the input", () => {
    const input = { ...BASE_INPUT };
    const snapshot = { ...input };

    createCustomerCandidateKey(input);

    expect(input).toEqual(snapshot);
  });
});
