'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

const publisher = pkg.publisher || 'local';
const name = pkg.name;
const version = pkg.version;
const displayName = pkg.displayName || name;
const description = pkg.description || '';
const categories = Array.isArray(pkg.categories) && pkg.categories.length > 0
  ? pkg.categories.join(',')
  : 'Other';

const distDir = path.join(rootDir, 'dist');
const outFile = path.join(distDir, `${name}-${version}.vsix`);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsix-build-'));

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

try {
  const extDir = path.join(tmpDir, 'extension');
  fs.mkdirSync(extDir, { recursive: true });

  const filesToInclude = [
    'package.json',
    'extension.js',
    'detailsView.js',
    'README.md',
    'CHANGELOG.md',
    'LICENSE',
    'assets/icon.png',
  ];
  for (const relPath of filesToInclude) {
    const src = path.join(rootDir, relPath);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required file: ${relPath}`);
    }
    const dest = path.join(extDir, relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }

  const contentTypesXml = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".png" ContentType="image/png"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
  <Override PartName="/extension/LICENSE" ContentType="text/plain"/>
</Types>
`;

  const bannerColor = pkg.galleryBanner && pkg.galleryBanner.color;
  const bannerTheme = pkg.galleryBanner && pkg.galleryBanner.theme;
  const propertiesXml = bannerColor || bannerTheme
    ? `    <Properties>\n${bannerColor ? `      <Property Id="Microsoft.VisualStudio.Services.Branding.Color" Value="${xmlEscape(bannerColor)}"/>\n` : ''}${bannerTheme ? `      <Property Id="Microsoft.VisualStudio.Services.Branding.Theme" Value="${xmlEscape(bannerTheme)}"/>\n` : ''}    </Properties>\n`
    : '';

  const vsixManifestXml = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xmlEscape(name)}" Version="${xmlEscape(version)}" Publisher="${xmlEscape(publisher)}"/>
    <DisplayName>${xmlEscape(displayName)}</DisplayName>
    <Description xml:space="preserve">${xmlEscape(description)}</Description>
    <Categories>${xmlEscape(categories)}</Categories>
    <Icon>extension/assets/icon.png</Icon>
${propertiesXml}  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/assets/icon.png" Addressable="true"/>
  </Assets>
</PackageManifest>
`;

  fs.writeFileSync(path.join(tmpDir, '[Content_Types].xml'), contentTypesXml, 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'extension.vsixmanifest'), vsixManifestXml, 'utf8');

  fs.mkdirSync(distDir, { recursive: true });
  if (fs.existsSync(outFile)) {
    fs.unlinkSync(outFile);
  }

  execFileSync('zip', ['-rq', outFile, '[Content_Types].xml', 'extension.vsixmanifest', 'extension'], {
    cwd: tmpDir,
    stdio: 'inherit',
  });

  const stat = fs.statSync(outFile);
  console.log(`Built dist/${path.basename(outFile)} (${stat.size} bytes)`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
