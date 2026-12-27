#!/bin/bash
S=/Users/maznahamanullah/code/routeflow/local-assets/mac-lead-scratch/w3205/read/b
W=/Users/maznahamanullah/code/wt/r4428-read/apps/web
D="$W/app/(dashboard)/invoices/new"
BASE=c5c64fe689b2f57130bda5165549d85a913e1056
cd "$W" || exit 9
clean() { rm -f "$D"/zz-r4784*; }
trap clean EXIT
git rev-parse HEAD
R="apps/web/app/(dashboard)/invoices/new"
git -C ../.. show "$BASE:$R/page.tsx" | sed 's#"./use-family-price"#"./zz-r4784-master-family"#' > "$D/zz-r4784-master-page.tsx"
git -C ../.. show "$BASE:$R/use-family-price.tsx" > "$D/zz-r4784-master-family.tsx"
for f in $S/zz-r4784*.ts*; do cp "$f" "$D/"; done
rm -f $S/out.jsonl
../../node_modules/.bin/jest zz-r4784 -w 2 > $S/jest.log 2>&1; echo "mine exit $?"
if [ -z "$ONLY" ]; then ../../node_modules/.bin/jest page.scan-in-price-box barcode-resolve use-family-price page.family-price page.scan- -w 4 > $S/jest-pr.log 2>&1; echo "pr exit $?"; fi
clean; git status --short
