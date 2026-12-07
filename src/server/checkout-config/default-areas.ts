/**
 * The built-in area lists a merchant imports from (G4, #226): Egypt's 27
 * governorates and Saudi Arabia's 13 regions, each with its main cities or
 * districts. Codes are ISO 3166-2. A starting point the merchant edits — fees,
 * minimums and ETAs are theirs to set; nothing here is priced.
 */
export type DefaultArea = { en: string; ar: string };
export type DefaultGovernorate = { code: string; en: string; ar: string; areas: DefaultArea[] };

const a = (en: string, ar: string): DefaultArea => ({ en, ar });

export const EGYPT_GOVERNORATES: DefaultGovernorate[] = [
  { code: "EG-C", en: "Cairo", ar: "القاهرة", areas: [
    a("Nasr City", "مدينة نصر"), a("Heliopolis", "مصر الجديدة"), a("Maadi", "المعادي"), a("New Cairo", "القاهرة الجديدة"),
    a("Downtown", "وسط البلد"), a("Zamalek", "الزمالك"), a("Shubra", "شبرا"), a("Mokattam", "المقطم"),
    a("Helwan", "حلوان"), a("Ain Shams", "عين شمس"), a("El Shorouk", "الشروق"), a("Madinaty", "مدينتي"),
  ] },
  { code: "EG-GZ", en: "Giza", ar: "الجيزة", areas: [
    a("Dokki", "الدقي"), a("Mohandessin", "المهندسين"), a("Agouza", "العجوزة"), a("Haram", "الهرم"), a("Faisal", "فيصل"),
    a("6th of October", "السادس من أكتوبر"), a("Sheikh Zayed", "الشيخ زايد"), a("Imbaba", "إمبابة"), a("Hadayek El Ahram", "حدائق الأهرام"),
  ] },
  { code: "EG-ALX", en: "Alexandria", ar: "الإسكندرية", areas: [
    a("Smouha", "سموحة"), a("Sidi Gaber", "سيدي جابر"), a("Miami", "ميامي"), a("Montaza", "المنتزه"), a("Agami", "العجمي"),
    a("Borg El Arab", "برج العرب"), a("Raml Station", "محطة الرمل"), a("Sporting", "سبورتنج"), a("Stanley", "ستانلي"),
  ] },
  { code: "EG-KB", en: "Qalyubia", ar: "القليوبية", areas: [
    a("Banha", "بنها"), a("Shubra El Kheima", "شبرا الخيمة"), a("Qalyub", "قليوب"), a("Obour", "العبور"), a("Khanka", "الخانكة"),
  ] },
  { code: "EG-SHR", en: "Sharqia", ar: "الشرقية", areas: [
    a("Zagazig", "الزقازيق"), a("10th of Ramadan", "العاشر من رمضان"), a("Belbeis", "بلبيس"), a("Abu Hammad", "أبو حماد"), a("Faqous", "فاقوس"),
  ] },
  { code: "EG-DK", en: "Dakahlia", ar: "الدقهلية", areas: [
    a("Mansoura", "المنصورة"), a("Talkha", "طلخا"), a("Mit Ghamr", "ميت غمر"), a("Dekernes", "دكرنس"), a("Belqas", "بلقاس"),
  ] },
  { code: "EG-GH", en: "Gharbia", ar: "الغربية", areas: [
    a("Tanta", "طنطا"), a("El Mahalla El Kubra", "المحلة الكبرى"), a("Kafr El Zayat", "كفر الزيات"), a("Zefta", "زفتى"),
  ] },
  { code: "EG-MNF", en: "Monufia", ar: "المنوفية", areas: [
    a("Shebin El Kom", "شبين الكوم"), a("Sadat City", "مدينة السادات"), a("Menouf", "منوف"), a("Ashmoun", "أشمون"), a("Quesna", "قويسنا"),
  ] },
  { code: "EG-BH", en: "Beheira", ar: "البحيرة", areas: [
    a("Damanhour", "دمنهور"), a("Kafr El Dawwar", "كفر الدوار"), a("Rashid", "رشيد"), a("Edku", "إدكو"), a("Abu Hummus", "أبو حمص"),
  ] },
  { code: "EG-KFS", en: "Kafr El Sheikh", ar: "كفر الشيخ", areas: [
    a("Kafr El Sheikh", "كفر الشيخ"), a("Desouk", "دسوق"), a("Baltim", "بلطيم"), a("Fuwwah", "فوه"),
  ] },
  { code: "EG-DT", en: "Damietta", ar: "دمياط", areas: [
    a("Damietta", "دمياط"), a("New Damietta", "دمياط الجديدة"), a("Ras El Bar", "رأس البر"), a("Faraskur", "فارسكور"),
  ] },
  { code: "EG-PTS", en: "Port Said", ar: "بورسعيد", areas: [a("Port Said", "بورسعيد"), a("Port Fouad", "بورفؤاد")] },
  { code: "EG-IS", en: "Ismailia", ar: "الإسماعيلية", areas: [
    a("Ismailia", "الإسماعيلية"), a("Fayed", "فايد"), a("El Qantara", "القنطرة"), a("Tell El Kebir", "التل الكبير"),
  ] },
  { code: "EG-SUZ", en: "Suez", ar: "السويس", areas: [a("Suez", "السويس"), a("Ain Sokhna", "العين السخنة"), a("Ataqa", "عتاقة")] },
  { code: "EG-FYM", en: "Faiyum", ar: "الفيوم", areas: [a("Faiyum", "الفيوم"), a("Sinnuris", "سنورس"), a("Ibsheway", "إبشواي"), a("Tamiya", "طامية")] },
  { code: "EG-BNS", en: "Beni Suef", ar: "بني سويف", areas: [
    a("Beni Suef", "بني سويف"), a("New Beni Suef", "بني سويف الجديدة"), a("El Wasta", "الواسطى"), a("Nasser", "ناصر"),
  ] },
  { code: "EG-MN", en: "Minya", ar: "المنيا", areas: [
    a("Minya", "المنيا"), a("New Minya", "المنيا الجديدة"), a("Mallawi", "ملوي"), a("Samalut", "سمالوط"), a("Beni Mazar", "بني مزار"),
  ] },
  { code: "EG-AST", en: "Asyut", ar: "أسيوط", areas: [
    a("Asyut", "أسيوط"), a("New Asyut", "أسيوط الجديدة"), a("Dayrut", "ديروط"), a("Manfalut", "منفلوط"), a("Abnub", "أبنوب"),
  ] },
  { code: "EG-SHG", en: "Sohag", ar: "سوهاج", areas: [a("Sohag", "سوهاج"), a("Akhmim", "أخميم"), a("Girga", "جرجا"), a("Tahta", "طهطا")] },
  { code: "EG-KN", en: "Qena", ar: "قنا", areas: [a("Qena", "قنا"), a("Nag Hammadi", "نجع حمادي"), a("Qus", "قوص"), a("Dishna", "دشنا")] },
  { code: "EG-LX", en: "Luxor", ar: "الأقصر", areas: [a("Luxor", "الأقصر"), a("Esna", "إسنا"), a("Armant", "أرمنت")] },
  { code: "EG-ASN", en: "Aswan", ar: "أسوان", areas: [a("Aswan", "أسوان"), a("Kom Ombo", "كوم أمبو"), a("Edfu", "إدفو"), a("Daraw", "دراو")] },
  { code: "EG-BA", en: "Red Sea", ar: "البحر الأحمر", areas: [
    a("Hurghada", "الغردقة"), a("Safaga", "سفاجا"), a("El Quseir", "القصير"), a("Marsa Alam", "مرسى علم"), a("El Gouna", "الجونة"),
  ] },
  { code: "EG-WAD", en: "New Valley", ar: "الوادي الجديد", areas: [a("Kharga", "الخارجة"), a("Dakhla", "الداخلة"), a("Farafra", "الفرافرة")] },
  { code: "EG-MT", en: "Matrouh", ar: "مطروح", areas: [
    a("Marsa Matrouh", "مرسى مطروح"), a("El Alamein", "العلمين"), a("Siwa", "سيوة"), a("El Dabaa", "الضبعة"),
  ] },
  { code: "EG-SIN", en: "North Sinai", ar: "شمال سيناء", areas: [a("Arish", "العريش"), a("Bir al-Abd", "بئر العبد"), a("Sheikh Zuweid", "الشيخ زويد")] },
  { code: "EG-JS", en: "South Sinai", ar: "جنوب سيناء", areas: [
    a("Sharm El Sheikh", "شرم الشيخ"), a("Dahab", "دهب"), a("El Tor", "الطور"), a("Nuweiba", "نويبع"), a("Saint Catherine", "سانت كاترين"),
  ] },
];

export const SAUDI_REGIONS: DefaultGovernorate[] = [
  { code: "SA-01", en: "Riyadh", ar: "الرياض", areas: [
    a("Riyadh", "الرياض"), a("Al Kharj", "الخرج"), a("Diriyah", "الدرعية"), a("Al Majmaah", "المجمعة"), a("Az Zulfi", "الزلفي"),
  ] },
  { code: "SA-02", en: "Makkah", ar: "مكة المكرمة", areas: [
    a("Makkah", "مكة المكرمة"), a("Jeddah", "جدة"), a("Taif", "الطائف"), a("Rabigh", "رابغ"), a("Al Qunfudhah", "القنفذة"),
  ] },
  { code: "SA-03", en: "Madinah", ar: "المدينة المنورة", areas: [a("Madinah", "المدينة المنورة"), a("Yanbu", "ينبع"), a("AlUla", "العلا"), a("Badr", "بدر")] },
  { code: "SA-04", en: "Eastern Province", ar: "المنطقة الشرقية", areas: [
    a("Dammam", "الدمام"), a("Khobar", "الخبر"), a("Dhahran", "الظهران"), a("Al Ahsa", "الأحساء"), a("Jubail", "الجبيل"),
    a("Qatif", "القطيف"), a("Hafar Al Batin", "حفر الباطن"),
  ] },
  { code: "SA-05", en: "Qassim", ar: "القصيم", areas: [a("Buraydah", "بريدة"), a("Unaizah", "عنيزة"), a("Ar Rass", "الرس"), a("Al Bukayriyah", "البكيرية")] },
  { code: "SA-06", en: "Hail", ar: "حائل", areas: [a("Hail", "حائل"), a("Baqaa", "بقعاء"), a("Al Ghazalah", "الغزالة")] },
  { code: "SA-07", en: "Tabuk", ar: "تبوك", areas: [a("Tabuk", "تبوك"), a("Al Wajh", "الوجه"), a("Duba", "ضباء"), a("Umluj", "أملج")] },
  { code: "SA-08", en: "Northern Borders", ar: "الحدود الشمالية", areas: [a("Arar", "عرعر"), a("Rafha", "رفحاء"), a("Turaif", "طريف")] },
  { code: "SA-09", en: "Jazan", ar: "جازان", areas: [a("Jazan", "جازان"), a("Sabya", "صبيا"), a("Abu Arish", "أبو عريش"), a("Samtah", "صامطة")] },
  { code: "SA-10", en: "Najran", ar: "نجران", areas: [a("Najran", "نجران"), a("Sharurah", "شرورة"), a("Habuna", "حبونا")] },
  { code: "SA-11", en: "Al Bahah", ar: "الباحة", areas: [a("Al Bahah", "الباحة"), a("Baljurashi", "بلجرشي"), a("Al Mandaq", "المندق")] },
  { code: "SA-12", en: "Al Jawf", ar: "الجوف", areas: [a("Sakaka", "سكاكا"), a("Dumat Al Jandal", "دومة الجندل"), a("Al Qurayyat", "القريات")] },
  { code: "SA-14", en: "Asir", ar: "عسير", areas: [a("Abha", "أبها"), a("Khamis Mushait", "خميس مشيط"), a("Bisha", "بيشة"), a("An Namas", "النماص")] },
];

/** The list offered to a store: its country's, Egypt's for anything else. */
export function defaultGovernoratesFor(country: string): DefaultGovernorate[] {
  return country === "SA" ? SAUDI_REGIONS : EGYPT_GOVERNORATES;
}
