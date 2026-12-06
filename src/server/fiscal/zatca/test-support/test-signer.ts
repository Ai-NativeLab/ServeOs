import { createHash, generateKeyPairSync, sign } from "node:crypto";

/**
 * A throwaway secp256k1 key and a self-signed certificate for tests.
 *
 * GENERATED AT RUNTIME, never committed: there is no key material in the
 * repository, and nothing here can be mistaken for (or used as) a ZATCA CSID.
 * The certificate is the smallest X.509 v3 structure Node will parse — enough
 * for the stamp code to read an issuer, a serial, a public key and a signature.
 */
export type TestSigner = { privateKeyPem: string; certificate: string };

function der(tag: number, ...parts: Buffer[]): Buffer {
  const content = Buffer.concat(parts);
  const length = content.length < 0x80
    ? Buffer.from([content.length])
    : content.length < 0x100
      ? Buffer.from([0x81, content.length])
      : Buffer.from([0x82, content.length >> 8, content.length & 0xff]);
  return Buffer.concat([Buffer.from([tag]), length, content]);
}

function oid(dotted: string): Buffer {
  const [first, second, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const chunk = [arc & 0x7f];
    for (let value = arc >> 7; value > 0; value >>= 7) chunk.unshift((value & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}

const rdn = (type: string, value: string) => der(0x31, der(0x30, oid(type), der(0x0c, Buffer.from(value, "utf8"))));
const utcTime = (value: string) => der(0x17, Buffer.from(value, "ascii"));

const ecdsaWithSha256 = () => der(0x30, oid("1.2.840.10045.4.3.2"));
let testCa: ReturnType<typeof generateKeyPairSync> | undefined;
let issued = 0;

/**
 * Issues a certificate for an arbitrary public key, signed by a throwaway test
 * CA — what the fake ZATCA hands back when it is sent a CSR. `label` ends up in
 * the subject CN so a test can tell a compliance certificate from a production one.
 */
export function testCertificateFor(publicKeyDer: Buffer, label = "TEST-EGS"): string {
  testCa ??= generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const issuer = der(0x30, rdn("2.5.4.10", "ServeOS Tests"), rdn("2.5.4.3", "ServeOS Test CA"));
  const subject = der(0x30, rdn("2.5.4.6", "SA"), rdn("2.5.4.10", "ServeOS Test Seller"), rdn("2.5.4.3", label));
  const serial = createHash("sha256").update(publicKeyDer).update(String(issued++)).digest().subarray(0, 8);
  serial[0] &= 0x7f; // keep the INTEGER positive
  serial[0] |= 0x01; // and never zero-led
  const tbs = der(
    0x30,
    der(0xa0, der(0x02, Buffer.from([2]))), // v3
    der(0x02, serial),
    ecdsaWithSha256(),
    issuer,
    der(0x30, utcTime("250101000000Z"), utcTime("350101000000Z")),
    subject,
    publicKeyDer,
  );
  const signature = sign("sha256", tbs, { key: testCa.privateKey, dsaEncoding: "der" });
  return der(0x30, tbs, ecdsaWithSha256(), der(0x03, Buffer.from([0]), signature)).toString("base64");
}

let cached: TestSigner | undefined;

export function testSigner(): TestSigner {
  if (cached) return cached;
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  cached = {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    certificate: testCertificateFor(publicKey.export({ type: "spki", format: "der" }), "TEST-EGS-1"),
  };
  return cached;
}
