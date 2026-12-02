# Tracer – Zeichnungen vektorisieren

Zweiter Modus der App (Panel: **Modus** Hochskalieren | Vektorisieren): Strichzeichnungen, technische Zeichnungen und flächige Grafiken werden zu gefüllten Vektorformen – Ausgabe als SVG, PDF oder EPS. Kein Modell, kein Download: reine Rechnung im Worker. Wunsch des Nutzers (01.12.2026): Farben 2–32 einstellbar, Linien/Konturen erkennen, erweiterte Regler (Kontrast, Pfad-Anzahl, Rundungen ↔ Ecken) **live**.

Dieser Stand folgt den **Umrissen** der Farbflächen: Was im Bild zu sehen ist, steht auch im Ergebnis – eine Linie ist eine schmale gefüllte Fläche, kein Strich mit Breite (siehe „Grenzen“).

## Ablauf (`src/scripts/trace/`, alles reine Funktionen, in Node testbar)

| Schritt | Datei | Inhalt |
|---|---|---|
| 1 Farben | `quantize.ts` | Kontrast (Tabelle), Transparenz → Weiß, Kantenpixel erkennen, Palette, jedes Pixel als Mischung zweier Palettenfarben |
| 1b Verläufe | `gradient.ts` | Farbstufen ohne Kante dazwischen → eine Fläche mit linearem Verlauf; Farbkrümel an weichen Übergängen aufräumen |
| 2 Umrisse | `contour.ts` | je Farbe eine Ebene, Umriss dort, wo die Deckung ½ kreuzt – zwischen den Pixeln |
| 3 Formen | `fit.ts` | Umriss → Kreise, Geraden mit scharfen Ecken, Bézier-Kurven |
| Ablauf | `trace.ts` | `prepare()` = 1+1b+2 (hängt an Farben + Kontrast + Verläufe an/aus), `shape()` = 3 (hängt an Pfade + Ecken), Löcher ihren Formen zuordnen |
| Dateien | `output.ts` | eigene Schreiber für SVG, PDF, EPS |
| Worker | `trace-worker.ts`, `../tracer.ts` | hält Bild und Umrisse; Seite schickt immer nur die neueste Anfrage |

### 1 Farben mit Kanten zwischen den Pixeln

- **Kantenpixel** (`findBlends`): ein Pixel, dessen Farbe zwischen zwei gegenüberliegenden Nachbarn liegt, die sich deutlich unterscheiden (waagerecht, senkrecht, beide Diagonalen). Es stimmt nicht über die Palette ab. Daneben „Kern“-Pixel (gleiche Farbe wie die vier Nachbarn = Inneres einer Fläche oder einer Linie ab 3 px).
- **Palette** (`buildPalette`): gewichtetes k-means über ein Farbhistogramm (ohne Kantenpixel), Start mit weit auseinander liegenden Farben – ein paar rote Buchstaben bekommen ihre Farbe neben einer Seite Weiß. Fast gleiche Farben werden zusammengelegt (Abstand < 16 immer; bis 26, wenn die seltenere nicht überwiegend eigene Flächen füllt – JPEG färbt eine Fläche fleckig ein, das ist dieselbe Farbe; eine Blattschattierung mit eigenen Flächen bleibt). Die gewählte Zahl ist eine **Obergrenze**. Verworfen: Abstand 26 für alle (Farnblätter verloren ihre Grüntöne) und 16 für alle (einfarbiges Pflanzenbild bekam JPEG-Farbstiche als Farben: 3 600 statt 53 Formen). **Zwischentöne fallen weg**: eine Farbe zwischen zwei häufigeren, die kaum als Fläche vorkommt (wenig Kern), ist das, was eine dünne Linie oder ein dünner Spalt zeigt, wenn sie ihr Pixel nur teilweise deckt (Hellblau zwischen zwei blauen Linien = Papier). Ebenso **Randfarben**: eine Farbe fast ohne Kern (< 3 %), die näher als 60 an einer häufigeren liegt, ist deren Rand (JPEG überschwingt an Kanten: dunkleres Grün um jedes grüne Blatt) – ohne das machte eine hohe Farbzahl aus einem zweifarbigen Bild 1 100 statt 53 Formen. Eine dünne Kontur in eigener Farbe liegt weit von den anderen und bleibt. Frei gewordene Plätze werden mit weiteren echten Farben gefüllt. Fast-Weiß (alle Kanäle ≥ 240, auch ein zweites: der graue Schleier um Formen auf weißem Papier) und Fast-Schwarz werden rein.
- **Mischung** (`quantize`): jedes Pixel = Farbe `a`, Farbe `b`, Anteil `t` von `b`. Kantenpixel bekommen die beste Mischung zweier Farben aus ihrer Umgebung (1, dann 2, dann 3 px), der Anteil ist die Deckung. Ein gewöhnliches Pixel fern jeder Palettenfarbe (dünne Linie/Spalt, die ihr Pixel teilweise deckt) wird Mischung aus Umgebungsfarbe und einer beliebigen Palettenfarbe. Von zwei Mischungen, die ein Pixel etwa gleich gut erklären, zählt die der näheren Farben (Kantenpixel einer dunkelbraunen Linie = Papier + Braun, nicht etwas mehr Papier + Schwarz). Kleine Flecken (≤ 40 px mitsamt Kantenpixeln, kein Kern) einer Farbe, die zwischen Umgebung und einer anderen Farbe liegt, werden ebenso als Mischung gelesen (graue Pixel im weißen Spalt zwischen zwei schwarzen Flächen) – aber nur hin zu einer Farbe, die wirklich als Fläche vorkommt, und nicht, wenn der Fleck genau die Palettenfarbe hat (kurzer Strich, Rippe, Buchstabe). **Fallstrick** (02.12.2026): ohne diese Einschränkungen zerfielen bei höherer Farbzahl alle dünnen dunklen Linien und die Schrift, sobald ein kaum vorkommendes Schwarz in der Palette lag.
- **Dünne Linien und Spalte** (Grat-Regel, 02.12.2026 nach dem Abgleich mit den Vorlagen): ein Umriss entsteht nur, wo der Anteil ½ kreuzt – eine Linie unter 1 px Breite verschwände, dünne Schrift zerbräche, eine 1-px-Linie käme zu schmal. Ein Grat-Pixel (Anteil größer als bei beiden Nachbarn quer zur Linie, dahinter ist die Farbe weg, daneben kein volles Pixel = kein weicher Rand einer Fläche) bekommt (1 + Breite) / 2, Breite = Summe der drei Anteile; die beiden Nachbarn werden leer. Zwischen leeren Nachbarn liegen die Umrisse dann genau `Breite` auseinander. Unter 0,25 px bleibt es unsichtbar (Rauschen) – außer es setzt eine sichtbare Linie fort (bis 0,08 px, über Nachbarschaft verkettet): sonst käme eine Linie, deren Breite um die Schwelle schwankt, gestrichelt. Über 1 px unverändert. Für dünne Linien/Spalte zählt bei gleich guter Erklärung die häufigere Farbe (Spalt zwischen zwei schwarzen Wänden = Papier, nicht eine graue Linie); ein Kantenpixel, das zu der einzigen Farbe um es herum nicht passt, gehört ebenfalls zu einer dünnen Linie. Wirkung (06.12.2026): hauchdünne Spalte kommen durchgehend statt gestrichelt, feine Strich-Punkt-Linien erscheinen, die vorher fehlten. Verworfen: fester Anhebe-Wert (0,65) – machte aus zwei aneinanderliegenden Linien einen 1,3 px breiten Spalt, wo die Vorlage 0,2 px hat, und ließ echte 0,5-px-Spalte je nach Lage verschwinden.

### 1b Verläufe (`gradient.ts`, 06.12.2026, Wunsch des Nutzers)

Eine Palette macht aus einem Verlauf Stufen. Zwischen zwei Stufen liegt im Bild aber gar keine Kante – daran wird ein Verlauf erkannt:

1. Flächen = zusammenhängende Pixel derselben Palettenfarbe.
2. Je Grenze zwischen zwei Flächen: **weich**, wenn fast keine Kantenpixel daran liegen und die Farbe quer zur Grenze im Mittel höchstens um 6 springt (Mittel über die ganze Grenze – gegen Rauschen fest; die Schwelle wächst mit dem gemessenen Rauschen und bei kurzen Grenzen).
3. Flächen mit weicher Grenze werden vereint – **nur solange die vereinte Fläche noch einem Verlauf folgt** (je Farbkanal eine Ebene durch ihre Pixel, Abweichung ≤ 11 bzw. 2,2 × Rauschen). Der Test braucht nur Summen über die Pixel, und Summen zweier Flächen addieren sich – deshalb billig. Ohne ihn wuchsen bei Blattwerk die dunklen Enden vieler Blätter zu einem Klumpen (verworfen: erst alles vereinen, dann prüfen – fast alles fiel durch).
4. Vereinte Flächen über mehrere Palettenfarben: Achse = gemeinsame Richtung der drei Kanal-Steigungen, Stopps = mittlere Farben in 16 Schritten entlang der Achse (ausgedünnt, wo sie auf einer Geraden liegen). Trifft das die Pixel (RMS ≤ 11 bzw. 2,6 × Rauschen) und ändert sich die Farbe um ≥ 18, wird die Fläche eine eigene „Farbe“ (Paint) mit Verlauf; sonst bleibt sie gestuft.
5. Winzige Flächen (≤ 24 px) mit weicher Grenze nehmen die Farbe ihres Nachbarn an – das beruhigt Ränder zwischen ähnlichen Farben, auch ohne Verlauf.

- Nach diesem Schritt stehen in `a`/`b` **Paint-Nummern** (Palettenfarben, dann Verläufe; können über 255 sein → `Uint16Array`, Stempel in `contour.ts` 16 bit). Die unterste Ebene (Seite) bleibt immer eine flache Farbe.
- Ein Bild ohne weiche Grenzen (gerenderte Strichzeichnung) wird nach einem Durchgang unverändert zurückgegeben (≈ +15 % Zeit in Stufe 1, Ergebnis identisch – Test).
- Ausgabe: SVG `linearGradient` (userSpaceOnUse), PDF Schattierungsmuster (PatternType 2 mit derselben Matrix wie der Inhalt, Funktion Typ 2 bzw. gestückelt Typ 3), EPS `shfill` durch die Form als Beschneidung (Sprachebene 3; ohne Verläufe bleibt die Datei Ebene 2). Geprüft: mehrstufiger Verlauf über PDF und EPS mit Ghostscript gerendert, mittlere Abweichung zur Quelle 0,3 von 255. **Fallstrick** EPS: nach `grestore` ist der alte Pfad wieder da – ohne `newpath` wurde die nächste Form mit dem Verlauf der vorigen gemalt.
- **Wirkung**: saubere Verläufe (Test: verrauschter Balken) werden *eine* Form statt 6–7 Stufen. Bei Illustrationen mit dichtem Blattwerk nur punktuell: in einem Beispiel 63 Verläufe (einzelne Blätter glatt), aber das Blattwerk bleibt großteils gestuft – die dunklen Enden aller Blätter fallen schon in der Palette in *eine* zusammenhängende Fläche, die kein einzelner Verlauf ist. Dafür bräuchte es eine Zerlegung nach Kanten statt nach Palettenfarben (anderer Ansatz, offen). Kosten: +0,1–0,6 s.
- Nicht erkannt: radiale Verläufe, Verläufe ins Papierweiß (auslaufende Blattspitzen verschwinden teils), Verläufe über unscharfe Kanten hinweg.

### 1c Weiche Grenzen zwischen ähnlichen Farben (`softenBorders`, 06.12.2026)

Zwischen zwei ähnlichen Farben (zwei Grüntöne eines Blatts im JPEG) reicht der Kontrast nicht für die Kantenerkennung; jedes Pixel bekam seine nähere Farbe, das Rauschen entschied Pixel für Pixel – der Rand kam zackig. Jetzt bekommt jedes reine Pixel neben einem reinen Pixel einer anderen flachen Farbe den Anteil dieser Farbe, den es wirklich hat (Lage zwischen den beiden Palettenfarben, ab 8 %). Der Umriss läuft dann dort, wo die Farbe auf halbem Weg ist. Läuft nach der Verlaufserkennung (die braucht die reinen Pixel an den Stufengrenzen). Scharfe Kanten bleiben unberührt (Anteil 0); Strichzeichnungen messen unverändert.

### 2 Umrisse

- Ebenen nach Fläche gestapelt (größte unten = Hintergrund, dünne Linien oben). Je Ebene „Marching Squares“ auf den Pixelmitten; Lage zwischen zwei Mitten `cross()`: scharfe Kante (gerendert) = gedeckte Länge, weiche Kante (Scan) = lineare Interpolation, dazwischen gemischt. Test: Rechteck-Ecken auf < 0,08 px genau.
- **Unterlappen**: wo eine Ebene an eine höhere grenzt, läuft sie 1,5 px darunter weiter (nur in Pixeln ohne Anteil einer tieferen Ebene). Ohne das zeigt jeder Betrachter zwischen zwei sich berührenden Formen eine Haarlinie des Hintergrunds; mit vollem Stapeln (jede Ebene = alles darüber) gäbe es jeden Umriss mehrfach und farbige Säume.
- Umrisse werden von Zelle zu Zelle verfolgt (jeder begonnene Umriss wird geschlossen – eine fehlende Zelle hatte anfangs ganze Wände verschluckt).

### 3 Formen (`fitContour`)

1. Kreis als Ganzes (Ausgleichskreis).
2. Polygon innerhalb der Toleranz (Teilen am fernsten Punkt); Zwischen-Ecken auf geraden Strecken wieder entfernen, wenn eine Gerade durch alle Punkte passt und die Punkte nicht **gebogen** liegen (Mittel-Drittel gegen Außen-Drittel – trennt Gerade von flachem Bogen).
3. Ecke oder Kurve: an einer Polygon-Ecke mit Drehwinkel φ schnitte eine glatte Kurve um etwa Kante × φ / 8 ab; ist das mehr als die Toleranz erlaubt, ist es eine echte Ecke. Dasselbe Maß sagt, ob eine Kante eine Gerade ist.
4. Geraden neu durch alle ihre Punkte (kleinste Quadrate), fast waagerecht/senkrecht → exakt; zwei Geraden treffen sich im Schnittpunkt.
5. **Ecken schärfen**: ein kurzes gerundetes Stück zwischen zwei Geraden ist deren Ecke, wenn der Schnittpunkt höchstens 1 px (bei „Ecken“ = 50) vom Umriss liegt (eine echte Rundung mit Radius r bleibt 0,4 r entfernt). Ebenso das stumpfe Ende eines Balkens/Schlitzes (zwei Ecken mit kurzem Stück dazwischen).
6. Kurven: kubische Béziers (kleinste Quadrate mit Neu-Parametrisierung, Teilen am größten Fehler – nach Schneider, „An algorithm for automatically fitting digitized curves“, eigene Umsetzung), tangential an die Nachbargerade; der Übergang liegt dort, wo der Umriss die Gerade wirklich verlässt (sonst Knick am Bogenanfang).
- **Kleine Formen** (Umriss ≤ 60 px): zuerst als Polygon mit höchstens sechs Geraden versucht (Strichel, kleines Quadrat, Dreieck – bei der Größe sind Ecke und Rundung am Drehwinkel nicht zu unterscheiden), sonst als Balken (Rechteck entlang der Hauptrichtung, für Strichel von 1–2 px Breite). Nur wenn der ganze Umriss nah am Polygon liegt; Ovale fallen durch.
- Kurvenanpassung ohne Rekursion und ohne Tiefengrenze (ein Umriss kann Tausende Stücke brauchen); Stücke über 400 Punkte werden vorab halbiert.
- Haarlinien: Toleranz höchstens 40 % der Formbreite (sonst fielen die beiden Seiten aufeinander). Kurze Splitter (< 6 px², dünner als ⅓ px) entfallen.
- **Fallstrick** (02.12.2026): beim Verschieben des Übergangs Gerade/Kurve fehlte eine Klammer – der Übergang lief in seltenen Fällen bis 40 % des *ganzen* Umrisses weit, ein Raum wurde zur schwarzen Fläche. Im Vergleich mit der Vorlage sofort sichtbar.

## Einstellungen (`TRACE` in `config.ts`)

| Regler | Bereich | Wirkung | Stufe |
|---|---|---|---|
| Farben | 2–32 (16) | Obergrenze inkl. Papierfarbe | 1 (≈ 0,5 s bei 6 MP) |
| Kontrast | 50–300 % (100) | blasse Linien stärken, grauen Grund räumen | 1 |
| Pfade | 0–100 (60) | wenige ↔ viele: Toleranz 2 → 0,2 px, Mindestfläche 40 → 0,25 px² (bei 60: 0,5 px / 1,9 px²) | 3 (≈ 10–60 ms) |
| Ecken | 0–100 (50) | rund ↔ eckig | 3 |
| Verläufe erkennen | an / aus (an) | Farbstufen ohne Kante → Verlauf | 1 (+0,1–0,6 s bei Farbbildern) |
| Format | SVG / PDF / EPS | Datei | nur Schreiben |
| Hintergrund | Behalten / Entfernen | Papierfarbe als Fläche oder durchsichtig | nur Schreiben |

## Ausgabe (`output.ts`)

- Je Farbe eine Gruppe, je Form ein Pfad (Umriss + Löcher, gegenläufig). 1 Bildpixel = 1 CSS-px (SVG) = 0,75 pt (PDF/EPS). Zahlen mit 2 Nachkommastellen; exakt waagerechte/senkrechte Linien als `H`/`V`.
- PDF 1.4, eine Seite, Inhalt per `CompressionStream` komprimiert (sonst unkomprimiert); EPS Level 2. Dateiname `<name>-trace.<ext>`.
- Geprüft: EPS und PDF mit Ghostscript gerendert = SVG-Rendering (identisch).

## Messwerte (Testrechner, Chrome)

- 2961×2079 (6 MP): Stufe 1 ≈ 0,5–0,7 s, Stufe 3 ≈ 10–60 ms; 63 Pfade, ≈ 870 Knoten, SVG 29 KB.
- 2965×7395 (22 MP): Stufe 1 ≈ 1,8 s. 9157×4581 (42 MP, 5 800 Formen): 4 s + 0,9 s.

## Abgleich mit den Vorlagen (02.12.2026)

Zu den Rasterbildern lagen die Vektor-Vorlagen (EPS bzw. SVG) vor. Vergleich: Vorlage und Tracer-Ergebnis (als PDF) mit **demselben** Renderer (Ghostscript) in doppelter Bildgröße, Tintenmasken (Deckung > ½ gegen die volle Farbe daneben – unabhängig vom Farbton), Unterschied ausgezählt; „breit“ = was nach Abziehen eines 1-px-Rands bleibt (Abweichungen über etwa 1 Bildpixel). Der SVG-Renderer von ImageMagick taugt dafür nicht (zeichnet Flächen ~0,4 px zu breit).

| Bilder | Tintenfläche gegen Vorlage | breite Abweichungen (Anteil der Tinte) |
|---|---|---|
| 10 CAD-Zeichnungen (1,5–3 k × 1,7–7,4 k px) | −0,7 … +3,0 % | 0,005–0,017 % (85–117 Pixel je Bild, fast alles in der Fußzeilen-Schrift) |
| Grundriss 2481×1749 | +5,5 % (dünne graue Linien kommen breiter) | 0,10 % |
| kleines Bild 438×363 | +1,5 % | 0,17 % (Schrift) |
| großer Plan 9157×4581 | +1,8 % (seit 06.12. mit den feinen Rasterlinien) | 0,7 % (Kreuzschraffur: Rauten von 3–4 px werden rundlich; Rand im JPG dicker als in der Vorlage) |

- Linienbreiten stimmen auf ≤ 0,1 px (z. B. 4,27 gegen 4,27 / 4,37 px), Formen decken sich. Die Lage weicht je Linie um 0,1–0,55 px ab – so weit liegt jede Linie **im JPG** neben der Vorlage (beim Export aufs Pixelraster gerückt); das kann der Tracer nicht wissen.
- Gefunden und behoben durch den Abgleich: Klammerfehler (s. o.), Spalt-Regel, Strichel als Ovale, Splitter-Filter verschluckte echte 0,5-px-Spalte.

### Farbillustrationen (7 Bilder mit Vektor-Vorlage)

Farbvergleich in doppelter Größe gegen das EPS (Raster und Vektor vorher über ihre Inhaltsrahmen bzw. per Suche nach Maßstab/Versatz ausgerichtet – Raster und Vorlage sind unterschiedlich beschnitten). „Mittel“ = mittlere Farbabweichung je Kanal (0–255), „breit“ = Anteil der Pixel mit klar anderer Farbe (> 48), die einen 1-px-Rand überstehen. Zum Vergleich jeweils das Rasterbild selbst (vergrößert) gegen das EPS – besser als das kann der Tracer kaum werden.

Stand 06.12.2026 (nach Verläufen, weichen Grenzen, feinerer Farbunterscheidung), Farbgrenze 16 → 32:

| Bild | Flächenfarben + Verläufe (16 / 32) | Tracer: Mittel, breit (16 → 32) | Rasterbild: Mittel, breit |
|---|---|---|---|
| Comic 960×720 | 12 / 12 | 8,7; 0,06 % | 9,7; 0,11 % |
| Heilpflanzen 1400×980 (einfarbig grün) | 2 / 2 | 2,2; 0,01 % | 3,7; 0,03 % |
| Blattwerk 1920×1584 (Verläufe) | 83 / 164 | 3,3 → 2,9; 0,12 → 0,08 % | 3,0; 0,13 % |
| Mädchen mit Tasse 1920² | 11 / 11 | 2,1; 0,12 % | 2,0; 0,20 % |
| Tropenblätter 1920×1152 | 18 / 19 | 2,4; 0,01 % | 2,7; 0,01 % |
| Topfpflanzen 1920² (viele Grüntöne) | 52 / 74 | 1,9 → 1,7; 0,02 % | 1,5; 0,04 % |
| Frühlingsmotive 1920×960 | 16 / 17 | 1,05 → 1,0; 0,00 % | 1,4; 0,00 % |

(Vor diesen Schritten, Grenze 8 → 32: Comic 12,9 → 8,7; Blattwerk 4,0 → 3,1; Topfpflanzen 3,0 → 2,1; Tropenblätter 3,2 → 3,0; Frühlingsmotive 2,7 → 1,2.)

- Mit Grenze 16–32 liegt das Ergebnis bei allen auf dem Niveau des Rasterbilds; die Grenze ist nur Obergrenze (einfarbige Bilder bleiben einfarbig). Deshalb Standard jetzt **16** statt 8 (Strichzeichnungen ändern sich dadurch nicht: 4–6 Farben).
- Aufwand: 0,5–1,5 s; bei Verläufen viele Formen (31 Farben: 6 700 Formen, 2,7 MB SVG) – Verläufe werden zu Farbstufen, das ist keine Stärke.
- Sichtbefund: Flächen und Konturen gut; an weichen Kanten zwischen ähnlichen Farben (JPEG-Vorschauen von Blättern) werden Ränder unruhig; sehr kleine Schrift bleibt teils brüchig.
- Achtung beim Ansehen: Übersichten nie mit dem Verkleinern von ImageMagick beurteilen – dünne Linien verschwinden dabei (sah aus wie fehlende Konturen, war keine).

### Vorher 4× hochskalieren? (06.12.2026 – geprüft, verworfen)

Vier Bilder im Browser mit dem Zeichnungs-Modell 4× hochskaliert, das Ergebnis vektorisiert und im Maßstab des Originals gegen dieselben EPS gemessen:

| Bild | direkt: breite Abweichung, Formen, Zeit | nach 4×: breite Abweichung, Formen, Zeit |
|---|---|---|
| kleines Bild 438×363 | 0,168 %, 62, 0,4 s | 0,120 %, 194, 0,9 s + 1,2 s Hochskalieren |
| Grundriss 2481×1749 | 0,084 %, 495, 2,8 s | 0,088 %, 7 120, 18 s + 12 s |
| CAD 2961×2079 | 0,017 %, 63, 2,5 s | 0,014 %, 1 477, 20 s + 18 s |
| Comic 960×720 (PNG, verlustfrei) | Mittel 8,7; 1 659 | Mittel 12,0; 8 849 |

(Zeiten aus dem Messskript in Node, nicht aus dem Browser.) Kein Genauigkeitsgewinn bei den großen Zeichnungen, 3- bis 23-mal so viele Formen (das Modell erfindet feine Struktur, die dann nachgezeichnet wird), Kanten im Sichtvergleich unruhiger; beim Comic schlechter. Nur das kleine Bild misst etwas besser, sieht aber nicht besser aus. Die Kanten liegen ohnehin schon feiner als ein Pixel (Schritt 2) – mehr Pixel bringen keine neue Information. Einschränkung des Versuchs: die JPEG-Fälle wurden nach dem Hochskalieren wieder als JPEG (Qualität 0,95) gespeichert.

## Grenzen (ehrlich)

- **Flächen, keine Mittellinien**: eine Linie ist ein gefüllter Umriss. Für CAD (Strich mit Breite) ist das nicht dasselbe. DWG wird nicht gelesen (kein freizügig lizenzierter Leser); geprüft wird gegen EPS/SVG-Exporte (s. o.).
- Die Lage einer Linie ist so genau wie im Rasterbild (bis ½ px neben der Vorlage, wenn der Export Linien aufs Pixelraster rückt).
- Sehr kleine Details (Öffnungen/Rauten von 3–4 px, Dreifarben-Stöße wie das schwarz-gelbe Fadenkreuz auf blauer Linie) kommen leicht verformt; scharfe Schrift ab ≈ 10 px Höhe ist gut lesbar, weich gerenderte kleine Schrift bricht teils; Schrift bleibt Fläche (kein Text-Objekt).
- Ein Spalt oder eine Linie, die das Bild selbst nur als Hauch zeigt (< 0,25 px), verschwindet.
- Verläufe: einfache lineare werden erkannt (s. „1b“), dichtes Blattwerk, radiale und ins Weiß auslaufende bleiben Stufen bzw. gehen verloren; Fotos sind nicht das Ziel.

## Prüfwege

- `npm test` → `tests/trace.test.ts`: Verlauf (verrauschter Balken → 1 Form mit Verlauf, Achse/Stopps, alle drei Formate; Strichzeichnung bleibt unberührt), Rechteck (4 Geraden, Ecken < 0,08 px, achsparallel), gedrehtes Quadrat, Ring (2 Kreise), keine Zusatzfarben durch weiche Kanten, Spalt < 1 px bleibt, Haarlinie bleibt, Unterlappen, SVG/EPS/PDF wohlgeformt (xref-Offsets).
- Abgleich mit Vorlagen wie oben beschrieben (lokal; Bilder und Vorlagen liegen nicht im Repo).
- Sichtprüfung: Ergebnis und Quelle nebeneinander stark vergrößert; im Browser Vorschau über die Vergleichsansicht (SVG bleibt beim Zoomen scharf).
