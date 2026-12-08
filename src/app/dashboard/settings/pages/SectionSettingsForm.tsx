"use client";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { ImageInput } from "@/components/dashboard/ImageInput";
import { LIMITS, type Section, type SectionType } from "@/server/pages/sections";

export type CatalogOption = { id: string; name: string; products: { id: string; name: string }[] };

type Field =
  | { kind: "text" | "textarea"; base: string; label: string; max: number }
  | { kind: "url"; key: string; label: string; hint: string }
  | { kind: "image"; key: string; label: string }
  | { kind: "choice"; key: string; label: string; options: { value: string; label: string }[] }
  | { kind: "check"; key: string; label: string }
  | { kind: "number"; key: string; label: string; min: number; max: number }
  | { kind: "category"; key: string; label: string }
  | { kind: "categories"; key: string; label: string }
  | { kind: "product"; key: string; label: string }
  | { kind: "products"; key: string; label: string }
  | { kind: "faq" }
  | { kind: "images"; key: string; label: string; max: number }
  | { kind: "benefits" };

const heading: Field = { kind: "text", base: "heading", label: "Heading", max: LIMITS.heading };

/** The editable settings of each section type, in form order. */
export const SECTION_FIELDS: Record<SectionType, Field[]> = {
  hero: [
    heading,
    { kind: "textarea", base: "subheading", label: "Subheading", max: LIMITS.subheading },
    { kind: "image", key: "imageUrl", label: "Image" },
    { kind: "text", base: "ctaLabel", label: "Button label", max: LIMITS.label },
    { kind: "url", key: "ctaHref", label: "Button link", hint: "A page on your store (/pages/about) or an https:// address" },
  ],
  banners: [],
  category_tiles: [heading, { kind: "categories", key: "categoryIds", label: "Categories (none ticked = all)" }],
  product_grid: [
    heading,
    { kind: "choice", key: "source", label: "Products", options: [{ value: "category", label: "From a category" }, { value: "picked", label: "Hand-picked" }] },
    { kind: "category", key: "categoryId", label: "Category" },
    { kind: "products", key: "productIds", label: "Hand-picked products (in order)" },
    { kind: "number", key: "limit", label: "How many to show", min: 1, max: 24 },
  ],
  featured_product: [heading, { kind: "textarea", base: "blurb", label: "Short description", max: LIMITS.subheading }, { kind: "product", key: "productId", label: "Product" }],
  faq: [heading, { kind: "faq" }],
  text_image: [
    heading,
    { kind: "textarea", base: "body", label: "Text", max: LIMITS.body },
    { kind: "image", key: "imageUrl", label: "Image (optional)" },
    { kind: "choice", key: "imagePosition", label: "Image side", options: [{ value: "start", label: "Before the text" }, { value: "end", label: "After the text" }] },
  ],
  video: [heading, { kind: "url", key: "url", label: "Video link", hint: "A YouTube or Vimeo link" }],
  store_info: [
    heading,
    { kind: "check", key: "showHours", label: "Show opening hours" },
    { kind: "check", key: "showMap", label: "Show a map link" },
    { kind: "url", key: "mapUrl", label: "Map link (optional)", hint: "A Google Maps or Apple Maps link; without one we link to your address" },
  ],
  catalog: [],
  gallery_hero: [
    { kind: "text", base: "headline", label: "Headline", max: LIMITS.heading },
    { kind: "textarea", base: "subheadline", label: "Subheadline", max: LIMITS.subheading },
    { kind: "images", key: "imageUrls", label: "More photos (after the product's own)", max: 6 },
  ],
  benefits: [heading, { kind: "benefits" }],
  order_form: [heading, { kind: "text", base: "buttonLabel", label: "Button label", max: LIMITS.label }],
  buy_bar: [{ kind: "text", base: "label", label: "Button label", max: LIMITS.label }],
};

type Values = Record<string, unknown>;

export function SectionSettingsForm({
  section, catalog, onChange,
}: {
  section: Section;
  catalog: CatalogOption[];
  onChange: (settings: Section["settings"]) => void;
}) {
  const values = section.settings as Values;
  const set = (key: string, value: unknown) => onChange({ ...values, [key]: value } as Section["settings"]);
  const fields = SECTION_FIELDS[section.type];
  const products = catalog.flatMap((c) => c.products);
  const idBase = `s-${section.id}`;

  if (fields.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {section.type === "catalog"
          ? "Your full menu or shop, with the cart. It stays on the home page; move it to where it should appear."
          : "Shows your active banners (Dashboard → Banners)."}
      </p>
    );
  }

  return (
    <div className="grid gap-4">
      {fields.map((f, i) => {
        if (f.kind === "text" || f.kind === "textarea") {
          const Control = f.kind === "text" ? Input : Textarea;
          return (
            <div key={i} className="grid gap-2 sm:grid-cols-2">
              {(["En", "Ar"] as const).map((lang) => (
                <div key={lang} className="grid gap-1">
                  <Label htmlFor={`${idBase}-${f.base}${lang}`}>{f.label} ({lang === "En" ? "English" : "Arabic"})</Label>
                  <Control
                    id={`${idBase}-${f.base}${lang}`}
                    dir={lang === "Ar" ? "rtl" : "ltr"}
                    maxLength={f.max}
                    value={String(values[`${f.base}${lang}`] ?? "")}
                    onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(`${f.base}${lang}`, e.target.value)}
                  />
                </div>
              ))}
            </div>
          );
        }
        if (f.kind === "url") {
          return (
            <div key={i} className="grid gap-1">
              <Label htmlFor={`${idBase}-${f.key}`}>{f.label}</Label>
              <Input id={`${idBase}-${f.key}`} dir="ltr" inputMode="url" value={String(values[f.key] ?? "")} onChange={(e) => set(f.key, e.target.value.trim())} />
              <p className="text-xs text-muted-foreground">{f.hint}</p>
            </div>
          );
        }
        if (f.kind === "image") {
          return (
            <div key={`${i}-${section.id}`} className="grid gap-1">
              <Label>{f.label}</Label>
              <ImageInput name={`${idBase}-${f.key}`} type="section" aspect="wide" defaultValue={String(values[f.key] ?? "")} onChange={(url) => set(f.key, url)} />
            </div>
          );
        }
        if (f.kind === "choice" || f.kind === "category" || f.kind === "product") {
          const options = f.kind === "choice" ? f.options
            : f.kind === "category" ? [{ value: "", label: "Choose…" }, ...catalog.map((c) => ({ value: c.id, label: c.name }))]
            : [{ value: "", label: "Choose…" }, ...products.map((p) => ({ value: p.id, label: p.name }))];
          return (
            <div key={i} className="grid gap-1">
              <Label htmlFor={`${idBase}-${f.key}`}>{f.label}</Label>
              <select
                id={`${idBase}-${f.key}`}
                className="h-9 rounded-md border bg-background px-2 text-sm"
                value={String(values[f.key] ?? "")}
                onChange={(e) => set(f.key, e.target.value)}
              >
                {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
          );
        }
        if (f.kind === "check") {
          return (
            <label key={i} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={values[f.key] === true} onChange={(e) => set(f.key, e.target.checked)} />
              {f.label}
            </label>
          );
        }
        if (f.kind === "number") {
          return (
            <div key={i} className="grid gap-1">
              <Label htmlFor={`${idBase}-${f.key}`}>{f.label}</Label>
              <Input
                id={`${idBase}-${f.key}`} type="number" min={f.min} max={f.max} className="w-28"
                value={Number(values[f.key] ?? f.min)}
                onChange={(e) => set(f.key, Math.min(f.max, Math.max(f.min, Math.round(Number(e.target.value) || f.min))))}
              />
            </div>
          );
        }
        if (f.kind === "categories" || f.kind === "products") {
          const chosen = (values[f.key] as string[] | undefined) ?? [];
          const options = f.kind === "categories" ? catalog.map((c) => ({ id: c.id, name: c.name })) : products;
          const toggle = (id: string) => set(f.key, chosen.includes(id) ? chosen.filter((x) => x !== id) : [...chosen, id]);
          return (
            <fieldset key={i} className="grid gap-1">
              <legend className="mb-1 text-sm font-medium">{f.label}</legend>
              <div className="grid max-h-48 gap-1 overflow-y-auto rounded-md border p-2">
                {options.length === 0 && <p className="text-xs text-muted-foreground">Nothing published yet.</p>}
                {options.map((o) => (
                  <label key={o.id} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={chosen.includes(o.id)} onChange={() => toggle(o.id)} />
                    {o.name}
                  </label>
                ))}
              </div>
            </fieldset>
          );
        }
        if (f.kind === "images") {
          const urls = (values[f.key] as string[] | undefined) ?? [];
          return (
            <div key={i} className="grid gap-2">
              <Label>{f.label}</Label>
              {urls.map((url, j) => (
                <div key={`${j}-${url}`} className="flex items-center gap-2">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={url} alt="" className="size-14 rounded object-cover" />
                  <Button type="button" variant="ghost" size="sm" onClick={() => set(f.key, urls.filter((_, k) => k !== j))}>Remove photo {j + 1}</Button>
                </div>
              ))}
              {urls.length < f.max && (
                <ImageInput key={urls.length} name={`${idBase}-${f.key}-new`} type="section" aspect="wide" onChange={(url) => url && set(f.key, [...urls, url])} />
              )}
            </div>
          );
        }
        if (f.kind === "benefits") {
          const list = (values.items as Values[] | undefined) ?? [];
          const setText = (j: number, key: string, value: string) =>
            set("items", list.map((it, k) => (k === j ? { ...it, [key]: value } : it)));
          return (
            <div key={i} className="grid gap-2">
              {list.map((it, j) => (
                <div key={j} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                  {(["En", "Ar"] as const).map((lang) => (
                    <div key={lang} className="grid gap-1">
                      <Label htmlFor={`${idBase}-benefit-${j}-${lang}`}>Benefit {j + 1} ({lang === "En" ? "English" : "Arabic"})</Label>
                      <Input
                        id={`${idBase}-benefit-${j}-${lang}`} dir={lang === "Ar" ? "rtl" : "ltr"} maxLength={LIMITS.subheading}
                        value={String(it[`text${lang}`] ?? "")} onChange={(e) => setText(j, `text${lang}`, e.target.value)}
                      />
                    </div>
                  ))}
                  <Button type="button" variant="ghost" size="sm" onClick={() => set("items", list.filter((_, k) => k !== j))}>Remove</Button>
                </div>
              ))}
              {list.length < 10 && (
                <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => set("items", [...list, { textEn: "", textAr: "" }])}>
                  Add a benefit
                </Button>
              )}
            </div>
          );
        }
        // FAQ items
        const items = (values.items as Values[] | undefined) ?? [];
        const setItem = (j: number, key: string, value: string) =>
          set("items", items.map((it, k) => (k === j ? { ...it, [key]: value } : it)));
        return (
          <div key={i} className="grid gap-3">
            {items.map((it, j) => (
              <fieldset key={j} className="grid gap-2 rounded-md border p-3">
                <legend className="text-sm font-medium">Question {j + 1}</legend>
                {(["question", "answer"] as const).map((part) => (
                  <div key={part} className="grid gap-2 sm:grid-cols-2">
                    {(["En", "Ar"] as const).map((lang) => {
                      const Control = part === "question" ? Input : Textarea;
                      const id = `${idBase}-faq-${j}-${part}${lang}`;
                      return (
                        <div key={lang} className="grid gap-1">
                          <Label htmlFor={id}>{part === "question" ? "Question" : "Answer"} ({lang === "En" ? "English" : "Arabic"})</Label>
                          <Control
                            id={id}
                            dir={lang === "Ar" ? "rtl" : "ltr"}
                            maxLength={part === "question" ? LIMITS.question : LIMITS.answer}
                            value={String(it[`${part}${lang}`] ?? "")}
                            onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setItem(j, `${part}${lang}`, e.target.value)}
                          />
                        </div>
                      );
                    })}
                  </div>
                ))}
                <Button type="button" variant="ghost" size="sm" className="justify-self-start" onClick={() => set("items", items.filter((_, k) => k !== j))}>
                  Remove question {j + 1}
                </Button>
              </fieldset>
            ))}
            {items.length < 20 && (
              <Button
                type="button" variant="outline" size="sm" className="justify-self-start"
                onClick={() => set("items", [...items, { questionEn: "", questionAr: "", answerEn: "", answerAr: "" }])}
              >
                Add a question
              </Button>
            )}
          </div>
        );
      })}
    </div>
  );
}
