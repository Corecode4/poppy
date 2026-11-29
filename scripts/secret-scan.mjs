import { resolve } from 'node:path';
import { scanRepositoryForSecrets } from '../src/security/secret-scanner.ts';

const rootDir = resolve(process.cwd());
const report = scanRepositoryForSecrets(rootDir);

console.log(
  JSON.stringify(
    {
      ok: report.ok,
      scannedFiles: report.scannedFiles,
      findingsCount: report.findings.length,
      findings: report.findings
    },
    null,
    2
  )
);

if (!report.ok) {
  process.exit(1);
}
