# AI Studio Repomix (`#repomix`, `#bundle`, `#repomix-split`)

Run sequentially on Linux (this repo ships no `repomix.config.json` or `.ps1`/`.bat` runners):

1. **Clean output dir:** `rm -rf repomix-output`
2. **Pack full repo (default):**
   `npx --yes repomix --split-output 120kb --output "repomix-output/bundle.txt"`
3. **Pack agents & docs only (no source code):**
   `npx --yes repomix --include "agents.md,.agents/**/*.md,plans/**/*.md,REPOMIX_INSTRUCTIONS.md" --output "repomix-output/agents.xml"`
4. **Mandatory `<= 130,000` char audit:**
   ```bash
   node -e "const fs=require('fs'),p=require('path');const d='repomix-output';for(const f of fs.readdirSync(d).sort()){const c=fs.readFileSync(p.join(d,f),'utf8').length;console.log(f,c,c<=130000?'[OK]':'[FAIL >130k]');}"
   ```
5. **Integrity & Limit Separation:** Never pass `--compress` or `--remove-comments` for patch-targeted bundles (breaks anchors). Keep this 130k CLI cap strictly separate from the Edge-Worker's `shared/platformLimits.ts` (`85k/100k` Gemini, `950k/1M` AI Studio). Confirm `aistudio/**`, `.aistudio/**`, and `public/assets/aistudio/**` are absent from output chunks.
