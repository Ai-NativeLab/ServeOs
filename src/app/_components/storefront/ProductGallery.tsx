"use client";
import { useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";

/** Which slide a key press moves to, or null when the key is not ours. Pure, for tests. */
export function galleryStep(key: string, dir: "ltr" | "rtl", index: number, count: number): number | null {
  const forward = dir === "rtl" ? "ArrowLeft" : "ArrowRight";
  const back = dir === "rtl" ? "ArrowRight" : "ArrowLeft";
  if (key === forward) return Math.min(count - 1, index + 1);
  if (key === back) return Math.max(0, index - 1);
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/**
 * G9: the product sheet's images. A horizontal scroll-snap track, so a phone
 * swipes natively; previous/next and dot buttons for a pointer; arrow keys
 * (following the reading direction), Home and End when the track has focus.
 * One image renders exactly as the sheet did before the gallery existed.
 */
export function ProductGallery({ images, alt }: { images: string[]; alt: string }) {
  const { t, locale } = useI18n();
  const dir = locale === "ar" ? "rtl" : "ltr";
  const trackRef = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);

  if (images.length === 0) return null;

  if (images.length === 1) {
    return (
      <div className="relative mt-4 mb-4 aspect-[16/10] w-full flex-none">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={images[0]} alt={alt} loading="lazy" width={800} height={500} className="sf-img h-full w-full" />
      </div>
    );
  }

  function go(next: number) {
    const track = trackRef.current;
    if (!track) return;
    setIndex(next);
    // Scroll the track only — scrollIntoView would also scroll the sheet.
    // Every slide is one track wide; a right-to-left track scrolls negative.
    const left = next * track.clientWidth * (dir === "rtl" ? -1 : 1);
    track.scrollTo({ left, behavior: "smooth" });
  }

  function onScroll() {
    const track = trackRef.current;
    if (!track || track.clientWidth === 0) return;
    // scrollLeft is negative in a right-to-left track; the magnitude is what counts.
    const i = Math.round(Math.abs(track.scrollLeft) / track.clientWidth);
    if (i !== index) setIndex(Math.min(images.length - 1, Math.max(0, i)));
  }

  return (
    <div className="relative mt-4 mb-4 w-full flex-none" aria-roledescription="carousel" aria-label={t("gallery.label")}>
      <div
        ref={trackRef}
        tabIndex={0}
        onScroll={onScroll}
        onKeyDown={(e) => {
          const next = galleryStep(e.key, dir, index, images.length);
          if (next === null) return;
          e.preventDefault();
          go(next);
        }}
        className="flex aspect-[16/10] w-full snap-x snap-mandatory overflow-x-auto rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring [scrollbar-width:none]"
      >
        {images.map((src, i) => (
          <div
            key={src + i}
            className="h-full w-full flex-none snap-center"
            role="group"
            aria-roledescription="slide"
            aria-label={t("gallery.slide", { n: i + 1, total: images.length })}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={src} alt={i === 0 ? alt : ""} loading={i === 0 ? "eager" : "lazy"} width={800} height={500} className="sf-img h-full w-full" />
          </div>
        ))}
      </div>

      <button
        type="button"
        onClick={() => go(Math.max(0, index - 1))}
        disabled={index === 0}
        aria-label={t("gallery.prev")}
        className="absolute start-2 top-1/2 grid size-9 -translate-y-1/2 place-items-center rounded-full bg-card/90 text-ink shadow disabled:opacity-0"
      >
        {dir === "rtl" ? <ChevronRight className="size-5" /> : <ChevronLeft className="size-5" />}
      </button>
      <button
        type="button"
        onClick={() => go(Math.min(images.length - 1, index + 1))}
        disabled={index === images.length - 1}
        aria-label={t("gallery.next")}
        className="absolute end-2 top-1/2 grid size-9 -translate-y-1/2 place-items-center rounded-full bg-card/90 text-ink shadow disabled:opacity-0"
      >
        {dir === "rtl" ? <ChevronLeft className="size-5" /> : <ChevronRight className="size-5" />}
      </button>

      <div className="mt-2 flex justify-center gap-1.5">
        {images.map((src, i) => (
          <button
            key={src + i}
            type="button"
            onClick={() => go(i)}
            aria-label={t("gallery.goTo", { n: i + 1 })}
            aria-current={i === index ? "true" : undefined}
            className={`size-2.5 rounded-full transition-colors ${i === index ? "bg-primary" : "bg-border"}`}
          />
        ))}
      </div>
    </div>
  );
}
