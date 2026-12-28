# tankolj-arak

A **TankoljOkosan** iOS-app árai, töltői és töltési díjai. A GitHub Actions óránként letölti a friss árakat,
naponta egyszer a töltőket, és a GitHub Pages-en közzéteszi őket. Az óránkénti futást az app árbejelentő szervere
(Cloudflare Worker) indítja `workflow_dispatch`-csel (`kind: prices`, töltők nélkül), mert a GitHub saját időzítése
megbízhatatlan (napi 3–4 futás 8 helyett); a 3 óránkénti GitHub-időzítés tartaléknak maradt. A töltési díjakat itt kézzel kell frissíteni. Az
app induláskor és előtérbe hozáskor innen tölti le az adatokat, így a frissítésükhöz nem kell App Store-frissítés.

Közzétett fájlok:
- `https://szigethymarcell07-afk.github.io/tankolj-arak/prices.json`: az árak, a töltési díjak (`evTariffs`) és
  egy rövid leírás a töltőlistáról (`chargers`: verzió, dátum, darabszám);
- `https://szigethymarcell07-afk.github.io/tankolj-arak/chargers.json`: a töltőlista. Az app csak akkor tölti le,
  ha a leírás szerint újabb, mint ami nála van.

## Licenc

A kutak és a töltők listája (`src/data/stations.json`, `src/data/chargers.json`, a közzétett `chargers.json` és a
`scripts/.cache/places.json`) az OpenStreetMap adataiból készült adatbázis: © OpenStreetMap-közreműködők, az
[Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/) szerint használható, és a belőle
készült adatbázist is ezzel a licenccel kell továbbadni (openstreetmap.org/copyright). Az országos átlagár forrása az
Európai Bizottság Weekly Oil Bulletinje és az EKB árfolyama; a kútonkénti árakra (`stationPrices.json`, `history/`) ez
a licenc nem vonatkozik.

## Mi történik egy futáskor (`.github/workflows/update-prices.yml`)

0. Csak a napi (02:40 UTC) és a kézi futásnál (az Actions fülről; a `kind: prices` indítás kihagyja): `scripts/build-chargers.mjs` letölti a nyilvános töltőket az
   OpenStreetMap-ből (Overpass) → `src/data/chargers.json`. A városnevekhez a `scripts/.cache/places.json`
   kell. A 7 napnál régebbi adatot és a 20%-nál nagyobb visszaesést elutasítja. Ha nem sikerül, a régi lista
   marad, és a futás folytatódik.
1. `scripts/update-prices.mjs --soft`: letölti az országos átlagárat (Európai Bizottság Weekly Oil Bulletin
   + EKB-árfolyam), ha a meglévő 6 óránál régebbi → `src/data/priceReference.json`. Hiba esetén a régi átlag marad, a futás csak
   figyelmeztet; ha 48 órája nem sikerült letölteni, a napi önellenőrzés (`scripts/health-check.mjs`) elbukik (e-mail).
2. `scripts/update-station-prices.mjs`: letölti a kútonkénti árakat a benzinkutarak.hu-ról, és párosítja őket
   a `src/data/stations.json` kútjaival → `src/data/stationPrices.json`. Ha a forrás nem érhető el, a lépés
   hibát jelez, a régi árak maradnak, a többi lépés (mentés, közzététel) lefut.
2b. `scripts/update-official-prices.mjs` (Hálózatok saját árai): a hálózatok által maguk közzétett, engedéllyel
   használt kútárak. Ma az Auchan (auchan.hu/benzinkutak, az MH Benzinkutak Kft. írásos engedélye, 2026-12-10): egy
   oldal mind a 19 kút árát tartalmazza, a szkript a `stations.json` Auchan-kútjaihoz párosítja (600 m-en belül,
   kölcsönösen a legközelebbi) → `src/data/officialPrices.json`. A `STATION_PRICES` kapcsolótól független, így
   kikapcsolt benzinkutarak.hu mellett is megy. Hiba esetén a régi fájl marad, és a futás hibát jelez.
2c. `scripts/check-ev-tariffs.mjs` (Töltési díjak, naponta egyszer a töltőkkel): a MOL Plugee, az OMV és az E.ON
   (edri.com) hivatalos díjoldaláról kiolvassa az árakat, és ha egy kicsit változott (legfeljebb 30%), átírja az
   `src/data/evTariffs.json`-ban. A Mobiliti-táblázat képét, a Lidl-oldalt és az ionity.eu magyar sorát csak
   figyeli, a kivonatukat az `src/data/evTariffWatch.json` őrzi.
   Ha egy figyelt oldal megváltozik, egy hivatalos oldal nem olvasható, vagy egy ár 30%-nál többet ugrik, a futás
   hibát jelez (e-mail), és a hibaüzenet megmondja, mit kell kézzel megnézni. A Shellt és a tolts.hu-t szándékosan nem tölti le:
   a felhasználási feltételeik tiltják a (gépi) másolást. A Tesla, Parkl, Penny és ALTE-GO díjait kézzel kell nézni. Kipróbálás írás nélkül:
   `node scripts/check-ev-tariffs.mjs --dry-run`.
3. Ha változott valami, commitolja az ár- és töltőfájlokat. Ezek a commitok egyben életben tartják az ütemezést: a GitHub
   60 nap aktivitás nélkül kikapcsolja az ütemezett workflow-kat.
3b. `scripts/update-history.mjs` (Ártörténet): a friss árakat hozzáírja az ártörténethez (`history/`, lent). Ha hibázik,
   a történet marad, ahogy volt, az árak mentése és közzététele folytatódik.
4. `scripts/build-site.mjs` összeállítja a `_site/prices.json`-t (benne a `src/data/evTariffs.json` díjaival) és a
   `_site/chargers.json`-t, és a Pages közzéteszi őket.

A workflow kézzel is indítható (Actions → Árfrissítés → Run workflow), és minden `main`-re történő push is
újra közzéteszi az adatokat. Push után a kútárak letöltése `--soft` módban fut: ha a forrás épp nem válaszol, a
futás nem bukik el, a korábbi árak maradnak, és a következő óránkénti futás pótolja.

A többi futás (`--grace`) átmeneti kapcsolódási hibánál háromszor újrapróbál (20 s, 1 perc, 3 perc után). Ha a forrás
utána sem válaszol, de a legutóbbi sikeres ellenőrzés 6 óránál frissebb, a futás csak figyelmeztet (sárga jelzés az
Actions oldalon, e-mail nélkül), és a korábbi árak maradnak. Ha 6 óránál régebbi, vagy a hiba nem átmeneti
(például megváltozott a forrás oldalának felépítése), a futás elbukik, és jön az értesítő.

## Ártörténet (`history/`, 2026-10-08)

Az app árdiagramjaihoz (országos átlag, kútonkénti árváltozás). A formátum a `scripts/price-history.mjs` elején van.
- `history/national.json`: üzemanyagonként a napi országos átlag (budapesti naponként a nap utolsó ellenőrzésekor
  érvényes napi kútárak átlaga, a gyanús forrásár és az „elavult?” ár nélkül; becsült és bejelentett ár itt eleve nincs).
- `history/stations/00.json` … `31.json`: kútonként csak a változások (óra, ár egész forintban; negatív: gyanús
  forrásár; 0: onnantól nincs napi ár). A kút fájlja: `shardOf(id)`, ugyanaz a függvény, mint az appban
  (`src/data/priceHistory.js`); a kettőt együtt kell módosítani.
- A `build-site.mjs` a `_site/history/`-ba másolja, és a `prices.json` `history` mezőjébe írja a leírását.
- Az eleje (2026-09-28 15:44-től) a git-történetből jött, egyszer: `node scripts/backfill-history.mjs --ref origin/main`
  (ez a 10-03 előtti, gyanús-jelölés nélküli változatokra az első jelölt változat jelöléseit viszi vissza, ha az ár
  ugyanaz volt). Újrafuttatva elölről építi fel a mappát.

## Töltési díjak frissítése (`src/data/evTariffs.json`)

Ha egy töltőhálózat árat változtat, ebben a fájlban kell átírni, és pusholni. (A MOL Plugee, az OMV és az E.ON kisebb
változásait a napi futás magától átírja, lásd 2c; a többinél a hibaüzenet szól.) A fájl formáját tartsd meg: a
szkript ugyanígy írja vissza, és ha eltér, nem ír bele, hanem hibát jelez. A push után pár percen belül
kint van, az app a következő megnyitáskor átveszi. Az appban lévő példány csak tartalék.

```bash
# a díjak átírása után:
npm run site     # ellenőrzi a fájlt; hibánál kiírja, melyik hálózatnál és sávnál van a gond
git add src/data/evTariffs.json && git commit -m "Töltési díjak frissítése" && git push
```

A fájl felépítése:
- `checked`: az ellenőrzés napja (`"2026-09-27"`), az app a forrásnál kiírja. Új ellenőrzésnél írd át.
- `networks`: hálózatonként `abbr`, `color`, `textColor` (a jelvény), `bands` (díjsávok), `note`, és ha kell,
  `memberNote`, `nightNote`, `source` (`label`, `url`).
- Egy sáv: `dc` (`true` = DC, `false` = AC), `upToKw` (eddig a teljesítményig érvényes; `null` = nincs felső
  határ), és legalább egy ár Ft/kWh-ban: `adhoc` (eseti, bankkártya/QR), `app` (applikációval), `member`
  (tagsággal), `night` (éjszakai). Helyszínenként eltérő árnál `[min, max]`. Az app az első illeszkedő sávot
  használja, ezért a sávok teljesítmény szerint növekvő sorrendben legyenek.
- Az `"Egyéb töltő"` hálózatnak mindig benne kell lennie (az ismeretlen hálózatok ezt kapják).

Hibás fájlnál a `build-site.mjs` kihagyja a díjakat a `prices.json`-ból (az appban a korábbi díjak maradnak), az
árak közzététele folytatódik, de a futás pirosan jelez az Actions fülön.

A hálózatnevek a `scripts/build-chargers.mjs` `NETWORK_RULES` listájából jönnek. Új hálózatnál oda is fel kell
venni (az app repójában is), különben a töltői „Egyéb töltő”-ként jelennek meg.

## Kapcsolat az app repójával

Az ár- és töltőletöltő szkriptek, a `src/data/stations.json` és a `scripts/.cache/places.json` **az app
repójából másolt** fájlok. Ha ott változnak (például az `npm run stations` új kútlistát készít), másold át őket
ide, és pushold:

```bash
cp ../benzinkút/scripts/update-prices.mjs ../benzinkút/scripts/update-station-prices.mjs ../benzinkút/scripts/update-official-prices.mjs ../benzinkút/scripts/build-chargers.mjs scripts/
cp ../benzinkút/src/data/stations.json src/data/
cp ../benzinkút/scripts/.cache/places.json scripts/.cache/
git add -A && git commit -m "Kútlista / szkriptek frissítése az appból" && git push
```

A töltési díjaknál fordított az irány: az `src/data/evTariffs.json` fő példánya itt van. Az appba beépítettet
időnként érdemes frissíteni (az app repójában: `cp ../tankolj-arak/src/data/evTariffs.json src/data/`), de ez nem
kötelező.

A `src/data/chargers.json`-t itt a workflow frissíti; az appba beépítettet időnként (`npm run chargers` az
appban) érdemes frissíteni, de ez nem kötelező.

Az árak a kutak azonosítóihoz (`osm-…`) tartoznak, ezért itt ugyanannak a kútlistának kell lennie, mint az
appban. Ezt a `prices.json` `stationsGeneratedAt` mezője mutatja.

## Helyi próba

```bash
npm run prices   # árak letöltése
npm run site     # _site/prices.json összeállítása
```
