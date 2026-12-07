import { serializeJsonLd, type JsonLd as JsonLdData } from "@/lib/seo/json-ld";

/**
 * Structured data as Next's JSON-LD guide recommends: a native script tag,
 * not `next/script` (it is data, not code). `serializeJsonLd` escapes
 * `<`, `>`, `&`, U+2028 and U+2029, so tenant text cannot end the element.
 */
export function JsonLd({ data }: { data: JsonLdData }) {
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(data) }} />;
}
