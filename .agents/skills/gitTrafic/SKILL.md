---
name: gitTrafic
description: Erstellt einen kompakten Nutzungs- und Traffic-Report für ein GitHub-Repository via `gh api` (Metadaten, Views, Clones, Referrers, Popular Paths, Releases). Triggered by #gitTrafic, /gitTrafic, #gitTraffic, or /gitTraffic.
---

# GitHub Traffic & Usage Report (`#gitTrafic` / `/gitTrafic`)

Erstellt einen vollständigen Nutzungs- und Traffic-Report für das angegebene GitHub-Repository (oder das aktuelle Workspace-Repository, falls kein `<owner>/<repo>` angegeben wurde).

## Ablauf

1. **Repository bestimmen:**
   - Nutze das vom User angegebene `<owner>/<repo>`.
   - Falls keines angegeben ist, ermittle es über `gh repo view --json nameWithOwner -q .nameWithOwner` oder `git remote get-url origin`.

2. **Endpunkte abfragen:**
   - Nutze bevorzugt `gh api` im Terminal (falls nicht verfügbar, aktives GitHub-MCP oder `curl` mit vorhandenem Token):
     1. `/repos/<owner>/<repo>` (Visibility, Stars, Forks, Watchers, Open Issues, Topics)
     2. `/repos/<owner>/<repo>/traffic/views` (Views & Unique Visitors der letzten 14 Tage)
     3. `/repos/<owner>/<repo>/traffic/clones` (Clones & Unique Cloners der letzten 14 Tage)
     4. `/repos/<owner>/<repo>/traffic/popular/referrers` (Top-Quellen)
     5. `/repos/<owner>/<repo>/traffic/popular/paths` (Meistbesuchte Dateien/Pfade)
     6. `/repos/<owner>/<repo>/releases` (Download-Counts aller Release-Assets, falls vorhanden)

3. **Fehlerbehandlung (`403` / `404`):**
   - Falls ein Endpunkt `403` oder `404` liefert, nenne kurz den genauen Grund (z. B. fehlende Push-/Admin-Rechte für Traffic-Daten, fehlender Token-Scope oder privates Repo) statt Daten zu raten.

## Ausgabeformat (kompakt auf Deutsch)

- **Repository-Metadaten:** Visibility, Stars/Watchers, Forks, Open Issues, Topics, Releases.
- **Kernzahlen-Tabelle:** Kleine Markdown-Tabelle mit `Gesamt (Total)`, `Unique` und dem Verhältnis `Total : Unique` für Views und Clones.
- **Top Referrers & Popular Paths:** Jeweils als kurze Bullet-Liste.
- **Fazit (2 Sätze):** Kurze Einschätzung, ob es nach echtem menschlichem Traffic oder eher nach Bot-/Scraper-Rauschen bzw. eigener/CI-Aktivität aussieht (anhand des Verhältnisses Total zu Unique und der aufgerufenen Pfade).
