import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { createCdpClient } from './android-cdp.mjs';
import { runCleanup } from './android-cleanup.mjs';
import { resolveDeviceSerial } from './android-device.mjs';
import {
  collectProcessDiagnostics,
  main as smoke,
  readPid,
  redactDiagnostics,
} from './android-smoke.mjs';

const packageName = process.env.ANDROID_PACKAGE_NAME || 'app.turnleaf.reader.debug';
export const title = 'Turnleaf CI EPUB';
export const volumeTwoTitle = `${title} Volume 2`;
export const seriesTitle = `${title} Series`;
export const secondaryTitle = 'Zz Pending EPUB';
export const mixedFormatSeriesTitle = 'Mixed Format Collected Editions';
export const mixedFormatVolumeOneTitle = 'Mixed Format Volume 1';
export const mixedFormatVolumeTwoTitle = 'Mixed Format Volume 2';
export const multiEpubSeriesTitle = 'Multi-EPUB Collected Editions';
export const multiEpubChapterTitle = 'Multi-EPUB Omnibus';
export const multiEpubPrimaryFileName = 'Volume-01.epub';
export const multiEpubSiblingFileName = 'Volume-02.epub';
export const rtlBookTitle = 'Turnleaf RTL EPUB';
export const verticalBookTitle = 'Turnleaf Vertical EPUB';
export const EXPECTED_BACKUP_VERSION = 5;
const key = 'turnleaf-ci-only';
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
const coverPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

let cachedSampleFont;
function readSampleWoff2Font() {
  if (cachedSampleFont) return cachedSampleFont;
  const archive = readFileSync(
    new URL('../dev/kavita/data/Books/lorem-ipsum.epub', import.meta.url),
  );
  const targetName = 'OEBPS/fonts/turnleaf-sample.woff2';
  let offset = 0;
  while (offset + 30 <= archive.length && archive.readUInt32LE(offset) === 0x04034b50) {
    const method = archive.readUInt16LE(offset + 8);
    const compressedSize = archive.readUInt32LE(offset + 18);
    const nameLen = archive.readUInt16LE(offset + 26);
    const extraLen = archive.readUInt16LE(offset + 28);
    const name = archive.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    if (name === targetName && method === 0) {
      cachedSampleFont = Buffer.from(archive.subarray(dataStart, dataStart + compressedSize));
      return cachedSampleFont;
    }
    offset = dataStart + compressedSize;
  }
  throw new Error(`Could not locate stored ${targetName} in sample EPUB.`);
}

let deviceSerial;
const adb = async (...args) =>
  (
    await promisify(execFile)('adb', [...(deviceSerial ? ['-s', deviceSerial] : []), ...args], {
      timeout: 20_000,
    })
  ).stdout.trim();

function makeStoredZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const dataBytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const checksum = crc32(dataBytes);
    const flags = name === 'mimetype' ? 0 : 0x0800;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(dataBytes.length, 18);
    local.writeUInt32LE(dataBytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, dataBytes);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(dataBytes.length, 20);
    central.writeUInt32LE(dataBytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += 30 + nameBytes.length + dataBytes.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const endOfCentralDirectory = Buffer.alloc(22);
  endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
  endOfCentralDirectory.writeUInt16LE(entries.length, 8);
  endOfCentralDirectory.writeUInt16LE(entries.length, 10);
  endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
  endOfCentralDirectory.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDirectory, endOfCentralDirectory]);
}

export function createJourneyEpub(
  hostileBaseUrl,
  { layout = 'ltr', title: customTitle, identifier: customIdentifier } = {},
) {
  const normalizedLayout =
    layout === 'rtl' || layout === 'vertical-rl' || layout === 'ltr' ? layout : 'ltr';
  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

  if (normalizedLayout === 'rtl' || normalizedLayout === 'vertical-rl') {
    const isVertical = normalizedLayout === 'vertical-rl';
    const lang = isVertical ? 'ja' : 'ar';
    const bookTitle = customTitle ?? (isVertical ? 'Sample Vertical-RL Book' : 'Sample RTL Book');
    const pubId =
      customIdentifier ??
      (isVertical
        ? 'urn:uuid:8f14e45f-ceea-4c9a-b1a5-turnleaf-vertical-rl'
        : 'urn:uuid:8f14e45f-ceea-4c9a-b1a5-turnleaf-rtl');
    const htmlDirAttr = isVertical ? '' : ' dir="rtl"';
    const bookCss = isVertical
      ? `html, body {
  writing-mode: vertical-rl;
  -epub-writing-mode: vertical-rl;
  -webkit-writing-mode: vertical-rl;
  line-height: 1.8;
}
h1 {
  font-size: 1.4em;
  margin-left: 1em;
}
p {
  margin: 0 0 0 0.8em;
}
`
      : `html, body {
  direction: rtl;
  text-align: right;
  line-height: 1.7;
}
h1 {
  font-size: 1.4em;
  border-bottom: 2px solid rgb(180, 83, 9);
}
p.lead {
  border-right: 3px solid rgb(180, 83, 9);
  padding-right: 0.75em;
}
`;
    const chapter1Paragraphs = isVertical
      ? [
          'これは縦書き電子書籍のテスト用サンプル本文です。右から左へページが進み、行が縦方向に流れます。',
          '読書位置の保存と復元が正しく動作することを確認するために、複数の段落を収録しています。',
        ]
      : [
          'هذا نص تجريبي لاختبار القراءة من اليمين إلى اليسار في الكتب الإلكترونية وتخطيط الصفحات المتعددة.',
          'تساعد هذه الفقرة في التحقق من انتقال الصفحات وحفظ موضع القراءة واستعادته بعد إعادة التحميل.',
        ];
    const chapter2Paragraphs = isVertical
      ? [
          '第二章では長い縦書きの文章を配置し、複数のページにまたがるページ送りと位置復元を検証します。朝の光が障子越しに差し込み、静かな書斎に柔らかな影を落としました。',
          '机の上には古い手帳と万年筆が置かれ、旅の記録が丁寧に綴られています。季節の移ろいを感じながら、ページを一枚ずつめくる時間は穏やかに過ぎていきます。',
          '夕暮れが近づくと、遠くの山の稜線が茜色に染まり、街の灯りが少しずつともり始めました。風に乗って届く鐘の音が、一日の終わりを静かに告げています。',
          '夜になり、机のランプを灯して再び本を開きます。縦に並ぶ文字を追いながら、前の章で記された言葉の意味をゆっくりと反芻しました。',
          '翌朝、雨上がりの庭に出ると、濡れた石畳に木々の緑が鮮やかに映っていました。新しい一日の始まりとともに、物語は次の展開へと進んでいきます。',
          '図書館の書架には数多くの物語が並び、それぞれの表紙が読者を待っています。縦書きの組版は長い歴史を持ち、今も変わらず親しまれています。',
          '川沿いの小道を歩くと、澄んだ水面に白い雲がゆっくりと流れていくのが見えました。橋のたもとで立ち止まり、季節ごとの景色を静かに思い出します。',
          '古い駅舎の待合室では、木のベンチに座る旅人たちがそれぞれの本を手に取っていました。遠くから響く列車の走行音が、穏やかな午後の空気に溶け込みます。',
          '書店の奥にある小さな棚には、装丁の美しい文庫本が整然と並べられていました。一冊ずつ背表紙を眺めながら、次に読む物語を選ぶ時間は格別です。',
          '雨が再び降り始め、軒先から落ちるしずくが一定のリズムを刻み始めました。温かいお茶を淹れて椅子に腰を下ろし、続きの段落へと視線を進めます。',
          '海辺の町へ向かう道すがら、潮の香りとともに遠い灯台の姿が視界に現れました。波の音を聞きながら手帳を開き、旅先で出会った風景を書き留めます。',
          '秋の風が木々の葉を揺らし、石段の上に金色の落ち葉が静かに積もっていきました。丘の上の見晴らし台からは、夕陽に照らされた町並みが一望できます。',
          '冬の朝は空気が澄み渡り、窓ガラスに描かれた霜の模様が朝日を受けてきらめきます。静寂の中で読み進める物語は、いつもより深く心に響きました。',
          '春先になると、川辺の桜並木につぼみが膨らみ、穏やかな陽気が町全体を包み込みます。新しい季節の訪れを感じながら、長い章の後半を読み続けます。',
          '古い時計塔の針が正午を指すころ、広場の周囲には心地よいざわめきが広がりました。木陰のベンチでページをめくり、登場人物たちの歩みをたどります。',
          '夜更けの書斎では、紙をめくるかすかな音だけが静かに響いていました。行間から伝わる情景を思い浮かべながら、さらに次のページへと読み進めます。',
          '旅の終わりに近づくにつれ、これまで訪れた町や人々の記憶が鮮やかによみがえります。長い道程を振り返りながら、最後の数段落を丁寧に味わいました。',
          '最後に、この章の結びとして、すべてのページが右から左へ自然に切り替わり、再読み込み後も同じ段落が表示されることを確認します。',
        ]
      : [
          'في الفصل الثاني نختبر التنقل بين الصفحات في نص عربي طويل يمتد عبر عدة أعمدة وصفحات متتالية للتأكد من ثبات الموضع المحفوظ.',
          'تشرق الشمس على المكتبة الهادئة وتنعكس أضواؤها الدافئة على الرفوف الخشبية المليئة بالكتب والمخطوطات القديمة.',
          'يواصل القارئ تقليب الصفحات من اليمين إلى اليسار بسلاسة، بينما يحفظ التطبيق موضع الفقرة الظاهرة بدقة عالية.',
          'عند المساء تهدأ الشوارع وتبدأ المصابيح الصغيرة في إضاءة النوافذ، فيعود القارئ لمتابعة الرحلة من حيث توقف تمامًا.',
          'تتعدد القصص والحكايات بين دفتي الكتاب، وكل فقرة تضيف تفاصيل جديدة تثري التجربة وتختبر التخطيط العمودي والأفقي.',
          'في صباح اليوم التالي يفتح القارئ الكتاب مجددًا بعد إعادة تشغيل التطبيق ليجد نفس الصفحة والفقرة دون أي فقدان للموقع.',
          'تمتد القاعة الكبرى بطول المبنى القديم، وتصطف فيها الطاولات الطويلة التي يجلس إليها الباحثون لتدوين الملاحظات ومراجعة الفصول.',
          'حين يهب نسيم العصر عبر النوافذ المفتوحة، تتحرك صفحات الدفاتر برفق وتملأ رائحة الورق والقهوة أرجاء المكان الهادئ.',
          'يتنقل السرد بين ذكريات السفر عبر المدن الساحلية والأسواق التراثية، حيث تحكي كل زاوية قصة قديمة عن الحرفيين والمسافرين.',
          'مع تقدم القراءة تتضح الروابط بين الفصول المختلفة، ويصبح من السهل متابعة الأحداث المتشابكة دون انقطاع أو تشتيت في العرض.',
          'في إحدى المحطات البعيدة توقف المسافر ليكتب رسالة مطولة يصف فيها ألوان الغروب فوق التلال وهدوء البحر عند المساء.',
          'تتنوع العبارات والفقرات الطويلة في هذا الجزء لضمان امتداد الفصل عبر عدة صفحات واضحة عند تكبير الخط أو تغييره.',
          'بعد استراحة قصيرة يعود القارئ إلى السطور التالية، فيلاحظ استقرار التمرير واتجاه النص العربي بشكل متناسق في كل عمود.',
          'تضيء الفوانيس المعلقة في الفناء الداخلي مع حلول الليل، ويجتمع الأصدقاء لتبادل الكتب ومناقشة المقاطع المفضلة من الرواية.',
          'في الفجر يعم السكون أرجاء الحي، وتبدو الحديقة الصغيرة أكثر إشراقًا بعد قطرات الندى التي غطت الأوراق والأزهار.',
          'يستمر الفصل في عرض مشاهد جديدة من الرحلة، مما يتيح اختبار الانتقال إلى موضع وسطي حقيقي قبل الوصول إلى نهاية الكتاب.',
          'قبل الختام يتأمل الراوي كل التجارب التي مر بها منذ بداية القصة، ويدون خلاصة رحلته في صفحات مرتبة وواضحة.',
          'وفي ختام هذا الفصل نتأكد من اكتمال التنقل بين الفصول واستمرارية العرض الصحيح لاتجاه النص العربي في جميع الحالات.',
        ];
    const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="${lang}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">${pubId}</dc:identifier>
    <dc:title>${bookTitle}</dc:title>
    <dc:language>${lang}</dc:language>
    <dc:creator>Turnleaf</dc:creator>
    <meta property="dcterms:modified">2026-09-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="book-css" href="styles/book.css" media-type="text/css"/>
    <item id="chapter1" href="text/chapter1.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter2" href="text/chapter2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx" page-progression-direction="rtl">
    <itemref idref="chapter1"/>
    <itemref idref="chapter2"/>
  </spine>
</package>
`;
    const navXhtml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${lang}"${htmlDirAttr}>
  <head>
    <title>Table of Contents</title>
  </head>
  <body>
    <nav epub:type="toc" id="toc">
      <h1>Table of Contents</h1>
      <ol>
        <li><a href="text/chapter1.xhtml">Chapter 1</a></li>
        <li><a href="text/chapter2.xhtml">Chapter 2</a></li>
      </ol>
    </nav>
  </body>
</html>
`;
    const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${pubId}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle>
    <text>${bookTitle}</text>
  </docTitle>
  <navMap>
    <navPoint id="navpoint-1" playOrder="1">
      <navLabel><text>Chapter 1</text></navLabel>
      <content src="text/chapter1.xhtml"/>
    </navPoint>
    <navPoint id="navpoint-2" playOrder="2">
      <navLabel><text>Chapter 2</text></navLabel>
      <content src="text/chapter2.xhtml"/>
    </navPoint>
  </navMap>
</ncx>
`;
    const renderParagraphs = (items) =>
      items
        .map((text, index) =>
          index === 0 ? `    <p class="lead">${text}</p>` : `    <p>${text}</p>`,
        )
        .join('\n');
    const chapter1Xhtml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="${lang}"${htmlDirAttr}>
  <head>
    <title>Chapter 1</title>
    <link rel="stylesheet" href="../styles/book.css" />
  </head>
  <body>
    <h1>Chapter 1</h1>
${renderParagraphs(chapter1Paragraphs)}
  </body>
</html>
`;
    const chapter2Xhtml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="${lang}"${htmlDirAttr}>
  <head>
    <title>Chapter 2</title>
    <link rel="stylesheet" href="../styles/book.css" />
  </head>
  <body>
    <h1>Chapter 2</h1>
${renderParagraphs(chapter2Paragraphs)}
  </body>
</html>
`;
    return makeStoredZip([
      ['mimetype', 'application/epub+zip'],
      ['META-INF/container.xml', containerXml],
      ['OEBPS/content.opf', contentOpf],
      ['OEBPS/nav.xhtml', navXhtml],
      ['OEBPS/toc.ncx', tocNcx],
      ['OEBPS/styles/book.css', bookCss],
      ['OEBPS/text/chapter1.xhtml', chapter1Xhtml],
      ['OEBPS/text/chapter2.xhtml', chapter2Xhtml],
    ]);
  }

  const includeHostile = Boolean(hostileBaseUrl);
  const sampleFont = readSampleWoff2Font();
  const sampleWav = Buffer.alloc(44 + 800, 0x80);
  sampleWav.write('RIFF', 0, 'ascii');
  sampleWav.writeUInt32LE(36 + 800, 4);
  sampleWav.write('WAVE', 8, 'ascii');
  sampleWav.write('fmt ', 12, 'ascii');
  sampleWav.writeUInt32LE(16, 16);
  sampleWav.writeUInt16LE(1, 20);
  sampleWav.writeUInt16LE(1, 22);
  sampleWav.writeUInt32LE(8000, 24);
  sampleWav.writeUInt32LE(8000, 28);
  sampleWav.writeUInt16LE(1, 32);
  sampleWav.writeUInt16LE(8, 34);
  sampleWav.write('data', 36, 'ascii');
  sampleWav.writeUInt32LE(800, 40);
  const sampleWavDataUrl = `data:audio/wav;base64,${sampleWav.toString('base64')}`;
  const ltrTitle = customTitle ?? 'Sample Lorem Ipsum';
  const ltrId = customIdentifier ?? 'urn:uuid:8f14e45f-ceea-4c9a-b1a5-turnleaf-sample';
  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="en">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">${ltrId}</dc:identifier>
    <dc:title>${ltrTitle}</dc:title>
    <dc:language>en</dc:language>
    <dc:creator>Turnleaf</dc:creator>
    <meta property="dcterms:modified">2026-09-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="book-css" href="styles/book.css" media-type="text/css"/>
    <item id="sample-font" href="fonts/turnleaf-sample.woff2" media-type="font/woff2"/>
    <item id="local-png" href="images/local.png" media-type="image/png"/>
    <item id="local-wav" href="audio/chime.wav" media-type="audio/wav"/>
    <item id="chapter1" href="text/chapter1.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter2" href="text/chapter2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="chapter1"/>
    <itemref idref="chapter2"/>
  </spine>
</package>
`;
  const navXhtml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">
  <head>
    <title>Table of Contents</title>
  </head>
  <body>
    <nav epub:type="toc" id="toc">
      <h1>Table of Contents</h1>
      <ol>
        <li><a href="text/chapter1.xhtml">Chapter 1</a></li>
        <li><a href="text/chapter2.xhtml">Chapter 2</a></li>
      </ol>
    </nav>
  </body>
</html>
`;
  const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${ltrId}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle>
    <text>${ltrTitle}</text>
  </docTitle>
  <navMap>
    <navPoint id="navpoint-1" playOrder="1">
      <navLabel><text>Chapter 1</text></navLabel>
      <content src="text/chapter1.xhtml"/>
    </navPoint>
    <navPoint id="navpoint-2" playOrder="2">
      <navLabel><text>Chapter 2</text></navLabel>
      <content src="text/chapter2.xhtml"/>
    </navPoint>
  </navMap>
</ncx>
`;
  const bookCss = includeHostile
    ? `@import url('${hostileBaseUrl}/packaged-import.css');
@\\69 mport '${hostileBaseUrl}/escaped-packaged-import.css';
@font-face {
  font-family: 'TurnleafSample';
  src: url('../fonts/turnleaf-sample.woff2') format('woff2'), url('${hostileBaseUrl}/hostile-font.woff2') format('woff2');
  font-weight: 400 700;
  font-style: normal;
}
h1 {
  font-family: 'TurnleafSample', Georgia, serif;
  letter-spacing: 0.04em;
  border-bottom: 2px solid rgb(180, 83, 9);
}
p.lead {
  border-left: 3px solid rgb(180, 83, 9);
  padding-left: 0.75em;
}
.packaged-local {
  background-image: url('../images/local.png');
}
.packaged-hostile-bg {
  background-image: url('${hostileBaseUrl}/packaged-bg.png');
}
.escaped-hostile-bg {
  background-image: \\75 rl('${hostileBaseUrl}/escaped-bg.png');
}
`
    : `@font-face {
  font-family: 'TurnleafSample';
  src: url('../fonts/turnleaf-sample.woff2') format('woff2');
  font-weight: 400 700;
  font-style: normal;
}
h1 {
  font-family: 'TurnleafSample', Georgia, serif;
  letter-spacing: 0.04em;
  border-bottom: 2px solid rgb(180, 83, 9);
}
p.lead {
  border-left: 3px solid rgb(180, 83, 9);
  padding-left: 0.75em;
}
.packaged-local {
  background-image: url('../images/local.png');
}
`;
  const chapter1Xhtml = includeHostile
    ? `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <title>Chapter 1</title>
    <base href="${hostileBaseUrl}/base/" />
    <link rel="stylesheet" href="${hostileBaseUrl}/remote.css" />
    <link rel="stylesheet" href="../styles/book.css" />
    <meta http-equiv="refresh" content="0;url=${hostileBaseUrl}/redirect" />
    <style>
      @import url('${hostileBaseUrl}/inline-import.css');
      .inline-hostile-bg {
        background-image: url('${hostileBaseUrl}/inline-bg.png');
      }
    </style>
  </head>
  <body onload="fetch('${hostileBaseUrl}/onload')">
    <script>fetch('${hostileBaseUrl}/script');</script>
    <iframe src="${hostileBaseUrl}/frame"></iframe>
    <form action="${hostileBaseUrl}/form"></form>
    <h1>Chapter 1</h1>
    <p class="lead inline-hostile-bg packaged-hostile-bg escaped-hostile-bg packaged-local" style="font-style: italic">
      Lorem ipsum dolor sit amet, consectetur adipiscing elit.
      <a id="internal-link" href="chapter2.xhtml">Next chapter</a>
      <a id="remote-link" href="${hostileBaseUrl}/leave">Leave</a>
      <img id="local-img" src="../images/local.png" alt="" width="1" height="1" />
      <img id="embedded-img" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" alt="" width="1" height="1" />
      <img id="hostile-img" src="${hostileBaseUrl}/img-src.png" alt="" width="1" height="1" />
      <img id="hostile-srcset" srcset="${hostileBaseUrl}/img-srcset.png 1x, ../images/local.png 2x" alt="" width="1" height="1" />
      <svg width="1" height="1"><image id="hostile-svg" href="${hostileBaseUrl}/svg-image.png" width="1" height="1" /></svg>
      <audio id="local-audio" preload="auto" src="../audio/chime.wav"></audio>
      <audio id="embedded-audio" preload="auto" src="${sampleWavDataUrl}"></audio>
      <audio id="hostile-audio" src="${hostileBaseUrl}/audio-src.mp3"></audio>
      <video id="hostile-video" src="${hostileBaseUrl}/video-src.mp4" poster="${hostileBaseUrl}/video-poster.png" width="1" height="1"></video>
    </p>
    <p>Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur.</p>
  </body>
</html>
`
    : `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <title>Chapter 1</title>
    <link rel="stylesheet" href="../styles/book.css" />
  </head>
  <body>
    <h1>Chapter 1</h1>
    <p class="lead packaged-local" style="font-style: italic">
      Lorem ipsum dolor sit amet, consectetur adipiscing elit.
      <a id="internal-link" href="chapter2.xhtml">Next chapter</a>
    </p>
    <p>Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur.</p>
  </body>
</html>
`;
  const chapter2Xhtml = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <title>Chapter 2</title>
    <link rel="stylesheet" href="../styles/book.css" />
  </head>
  <body>
    <h1>Chapter 2</h1>
    <p class="lead">At vero eos et accusamus et iusto odio dignissimos ducimus qui blanditiis praesentium voluptatum deleniti atque corrupti quos dolores et quas molestias excepturi sint occaecati cupiditate non provident.</p>
    <p>Similique sunt in culpa qui officia deserunt mollitia animi, id est laborum et dolorum fuga. Et harum quidem rerum facilis est et expedita distinctio nam libero tempore.</p>
    <p>Cum soluta nobis est eligendi optio cumque nihil impedit quo minus id quod maxime placeat facere possimus, omnis voluptas assumenda est, omnis dolor repellendus.</p>
    <p>Temporibus autem quibusdam et aut officiis debitis aut rerum necessitatibus saepe eveniet ut et voluptates repudiandae sint et molestiae non recusandae.</p>
    <p>Itaque earum rerum hic tenetur a sapiente delectus, ut aut reiciendis voluptatibus maiores alias consequatur aut perferendis doloribus asperiores repellat.</p>
    <p>Quis autem vel eum iure reprehenderit qui in ea voluptate velit esse quam nihil molestiae consequatur, vel illum qui dolorem eum fugiat quo voluptas nulla pariatur.</p>
    <p>Ut aut reiciendis voluptatibus maiores alias consequatur aut perferendis doloribus asperiores repellat. <a id="chapter1-link" href="chapter1.xhtml">Previous chapter</a> The end.</p>
  </body>
</html>
`;

  return makeStoredZip([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', containerXml],
    ['OEBPS/content.opf', contentOpf],
    ['OEBPS/nav.xhtml', navXhtml],
    ['OEBPS/toc.ncx', tocNcx],
    ['OEBPS/styles/book.css', bookCss],
    ['OEBPS/fonts/turnleaf-sample.woff2', sampleFont],
    ['OEBPS/images/local.png', ONE_PIXEL_PNG],
    ['OEBPS/audio/chime.wav', sampleWav],
    ['OEBPS/text/chapter1.xhtml', chapter1Xhtml],
    ['OEBPS/text/chapter2.xhtml', chapter2Xhtml],
  ]);
}

export function createJourneyChapterArchive(
  epubBuffer,
  {
    epubEntryName = 'Volume-1.epub',
    companionEntryName = 'Volume-1-Scan.pdf',
    companionContent = Buffer.from('%PDF-1.4\n% Turnleaf synthetic companion\n%%EOF\n', 'utf8'),
  } = {},
) {
  return makeStoredZip([
    [epubEntryName, epubBuffer],
    [companionEntryName, companionContent],
  ]);
}

async function waitFor(label, check, { timeoutMs = 30_000, pollMs = 250 } = {}) {
  const end = Date.now() + timeoutMs;
  let lastError;
  do {
    if (receivedSignal)
      throw new Error(`Android reading journey interrupted by ${receivedSignal}.`);
    try {
      const value = await check();
      if (receivedSignal)
        throw new Error(`Android reading journey interrupted by ${receivedSignal}.`);
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(pollMs);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}.`, { cause: lastError });
}

export async function waitForDisconnectedState(
  label,
  web,
  fixture,
  { settleMs = 500, pollMs = 250, now = Date.now } = {},
) {
  let disconnectedSince = null;
  let stableRequestCount = -1;
  await waitFor(
    label,
    async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      if (
        status?.connected !== false ||
        status?.connectionType !== 'none' ||
        fixture.inFlightRequests > 0
      ) {
        disconnectedSince = null;
        stableRequestCount = -1;
        return false;
      }
      const currentReqCount = fixture.requestCount;
      const currentTime = now();
      if (disconnectedSince === null || currentReqCount !== stableRequestCount) {
        disconnectedSince = currentTime;
        stableRequestCount = currentReqCount;
        return settleMs <= 0;
      }
      return currentTime - disconnectedSince >= settleMs;
    },
    { pollMs },
  );
}

export function isOutboundWebViewRequest(rawUrl, appOrigin = 'https://localhost') {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return false;
    }
    return url.origin !== appOrigin;
  } catch {
    return false;
  }
}

export async function attachNetworkMonitor(cdp, { appOrigin = 'https://localhost' } = {}) {
  const outboundRequests = [];
  const unsubscribe = cdp.on('Network.requestWillBeSent', (params) => {
    const url = params?.request?.url;
    if (isOutboundWebViewRequest(url, appOrigin)) {
      outboundRequests.push(url);
    }
  });
  try {
    await cdp.send('Network.enable');
  } catch (error) {
    unsubscribe();
    throw error;
  }
  return {
    outboundRequests,
    clear() {
      outboundRequests.length = 0;
    },
    assertNoOfflineRequests(context = 'offline reload') {
      if (outboundRequests.length > 0) {
        throw new Error(
          `Turnleaf emitted outbound WebView requests during ${context}: ${outboundRequests.join(', ')}.`,
        );
      }
    },
    dispose: unsubscribe,
  };
}

async function connectWebView() {
  const pid = await waitFor('app process', () => readPid(adb, packageName));
  const port = await adb('forward', 'tcp:0', `localabstract:webview_devtools_remote_${pid}`);
  try {
    const endpoint = await waitFor('debug WebView', async () => {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(1000),
      });
      const pages = await response.json();
      return pages.find((page) => page.type === 'page')?.webSocketDebuggerUrl;
    });
    const socket = new WebSocket(endpoint);
    await once(socket, 'open', { signal: AbortSignal.timeout(5_000) });
    const cdp = createCdpClient(socket);
    try {
      const network = await attachNetworkMonitor(cdp);
      return {
        evaluate: (expression) => cdp.evaluate(expression),
        outboundRequests: network.outboundRequests,
        clearOutboundRequests: () => network.clear(),
        assertNoOfflineRequests: (context) => network.assertNoOfflineRequests(context),
        async close() {
          network.dispose();
          cdp.close();
          await adb('forward', '--remove', `tcp:${port}`);
        },
      };
    } catch (error) {
      cdp.close();
      throw error;
    }
  } catch (error) {
    await adb('forward', '--remove', `tcp:${port}`);
    throw error;
  }
}

export async function startFixture({
  crossOriginRedirects = false,
  sameOriginRedirects = true,
  gateDownloads = false,
  mixedFormatSeries = false,
  multiEpubSeries = false,
  layoutBooks = false,
} = {}) {
  const uploads = [];
  let downloads = 0;
  let cbzDownloads = 0;
  let failedProgressUploads = 0;
  let gatedDownloads = 0;
  let cancelledDownloads = 0;
  let covers = 0;
  let coverRedirects = 0;
  let downloadRedirects = 0;
  let sameOriginCoverRedirects = 0;
  let sameOriginDownloadRedirects = 0;
  let foreignAuthHeaders = 0;
  let requestCount = 0;
  let inFlightRequests = 0;
  let seriesListRequests = 0;
  let seriesDetailRequests = 0;
  let seriesMetadataRequests = 0;
  let offline = false;
  let redirectCrossOrigin = crossOriginRedirects;
  let redirectSameOrigin = sameOriginRedirects;
  let holdDownloads = gateDownloads;
  let secondaryBook = false;
  let includeMixedFormatSeries = Boolean(mixedFormatSeries);
  let includeMultiEpubSeries = Boolean(multiEpubSeries);
  let includeLayoutBooks = Boolean(layoutBooks);
  let failProgressUploads = false;
  let chapterTitle = title;
  let includeExtraChapter = false;
  let seriesMetadata = { summary: '', writers: [] };
  const remoteProgressOverrides = new Map();
  let nextProgressUploadFailureStatus = null;
  const pendingDownloadGates = new Set();
  let epub = Buffer.alloc(0);
  let multiEpubSibling = Buffer.alloc(0);
  let multiEpubCbz = Buffer.alloc(0);
  let rtlEpub = Buffer.alloc(0);
  let verticalEpub = Buffer.alloc(0);
  let mixedFormatArchive = Buffer.alloc(0);
  const seriesCreatedUtc = '2026-09-01T00:00:00Z';
  const extraChapterTitle = 'Field Notes Appendix';
  const offlineRequests = [];
  const hostileRequests = [];
  const notFoundPaths = [];
  const foreignRequests = [];
  const emptyProgress = { libraryId: 1, seriesId: 1, volumeId: 1, chapterId: 1, pageNum: 0 };

  const foreignServer = createServer((request, response) => {
    foreignRequests.push(new URL(request.url, 'http://localhost').pathname);
    if (request.headers['x-api-key']) {
      foreignAuthHeaders += 1;
    }
    response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end('foreign');
  });
  foreignServer.listen(0, '127.0.0.1');
  await once(foreignServer, 'listening');
  const foreignPort = foreignServer.address().port;
  const foreignOrigin = `http://127.0.0.1:${foreignPort}`;

  const server = createServer(async (request, response) => {
    const requestUrl = new URL(request.url, 'http://localhost');
    const path = requestUrl.pathname;
    if (path.startsWith('/hostile/')) {
      hostileRequests.push(path);
      response.writeHead(204).end();
      return;
    }
    if (path === '/connectivity-check') {
      response.writeHead(503).end();
      return;
    }
    requestCount += 1;
    inFlightRequests += 1;
    let settled = false;
    const onDone = () => {
      if (settled) return;
      settled = true;
      inFlightRequests -= 1;
    };
    response.once('finish', onDone);
    response.once('close', onDone);
    if (request.headers['x-api-key'] !== key) {
      response.writeHead(401).end();
      return;
    }
    if (offline) {
      offlineRequests.push(path);
      response.writeHead(503).end();
      return;
    }
    const latestChapterUpload = (targetChapterId) =>
      [...uploads].reverse().find((item) => item.chapterId === targetChapterId);
    const volumeOnePagesRead = latestChapterUpload(1)?.pageNum ?? 0;
    const volumeTwoPagesRead = latestChapterUpload(2)?.pageNum ?? 0;
    const pagesRead = volumeOnePagesRead + volumeTwoPagesRead;
    let body;
    switch (path) {
      case '/api/Health':
        body = { version: '0.0.0-ci' };
        break;
      case '/api/Account/refresh-account':
        body = { id: 1, username: 'reader' };
        break;
      case '/api/Library/libraries':
        body = [{ id: 1, name: 'Books', type: 2 }];
        break;
      case '/api/Collection':
      case '/api/Review/all':
      case '/api/want-to-read/v2':
      case '/api/ReadingList/lists':
        body = [];
        break;
      case '/api/Series/v2': {
        const pageNumber = Number.parseInt(
          requestUrl.searchParams.get('pageNumber') ??
            requestUrl.searchParams.get('PageNumber') ??
            '1',
          10,
        );
        if (pageNumber <= 1) seriesListRequests += 1;
        body =
          pageNumber > 1
            ? []
            : [
                {
                  id: 1,
                  libraryId: 1,
                  name: seriesTitle,
                  format: 3,
                  pages: 4,
                  pagesRead,
                  created: seriesCreatedUtc,
                  latestReadDate:
                    uploads.length > 0 ? '2026-09-08T12:00:00Z' : '0001-01-01T00:00:00',
                  lastChapterAddedUtc: seriesCreatedUtc,
                },
                ...(secondaryBook
                  ? [
                      {
                        id: 2,
                        libraryId: 1,
                        name: secondaryTitle,
                        format: 3,
                        pages: 2,
                        pagesRead: 0,
                        created: seriesCreatedUtc,
                        latestReadDate: '0001-01-01T00:00:00',
                        lastChapterAddedUtc: seriesCreatedUtc,
                      },
                    ]
                  : []),
                ...(includeMixedFormatSeries
                  ? [
                      {
                        id: 3,
                        libraryId: 1,
                        name: mixedFormatSeriesTitle,
                        format: 3,
                        pages: 322,
                        pagesRead: 0,
                        created: seriesCreatedUtc,
                        latestReadDate: '0001-01-01T00:00:00',
                        lastChapterAddedUtc: seriesCreatedUtc,
                      },
                    ]
                  : []),
                ...(includeLayoutBooks
                  ? [
                      {
                        id: 4,
                        libraryId: 1,
                        name: rtlBookTitle,
                        format: 3,
                        pages: 2,
                        pagesRead: latestChapterUpload(6)?.pageNum ?? 0,
                        created: seriesCreatedUtc,
                        latestReadDate: '0001-01-01T00:00:00',
                        lastChapterAddedUtc: seriesCreatedUtc,
                      },
                      {
                        id: 5,
                        libraryId: 1,
                        name: verticalBookTitle,
                        format: 3,
                        pages: 2,
                        pagesRead: latestChapterUpload(7)?.pageNum ?? 0,
                        created: seriesCreatedUtc,
                        latestReadDate: '0001-01-01T00:00:00',
                        lastChapterAddedUtc: seriesCreatedUtc,
                      },
                    ]
                  : []),
                ...(includeMultiEpubSeries
                  ? [
                      {
                        id: 6,
                        libraryId: 1,
                        name: multiEpubSeriesTitle,
                        format: 3,
                        pages: 4,
                        pagesRead: 0,
                        created: seriesCreatedUtc,
                        latestReadDate: '0001-01-01T00:00:00',
                        lastChapterAddedUtc: seriesCreatedUtc,
                      },
                    ]
                  : []),
              ];
        break;
      }
      case '/api/Series/series-detail': {
        seriesDetailRequests += 1;
        const seriesId = Number(requestUrl.searchParams.get('seriesId') || '1');
        const isSecondary = secondaryBook && seriesId === 2;
        const isMixedFormat = includeMixedFormatSeries && seriesId === 3;
        const isRtlBook = includeLayoutBooks && seriesId === 4;
        const isVerticalBook = includeLayoutBooks && seriesId === 5;
        const isMultiEpub = includeMultiEpubSeries && seriesId === 6;
        body = isSecondary
          ? {
              volumes: [
                {
                  id: 3,
                  number: 1,
                  minNumber: 1,
                  chapters: [
                    {
                      id: 3,
                      volumeId: 3,
                      minNumber: 1,
                      sortOrder: 1,
                      title: secondaryTitle,
                      titleName: secondaryTitle,
                      pages: 2,
                      pagesRead: 0,
                      format: 3,
                      files: [{ id: 3, format: 3, extension: '.epub', bytes: epub.length }],
                    },
                  ],
                },
              ],
            }
          : isRtlBook
            ? {
                volumes: [
                  {
                    id: 6,
                    number: 1,
                    minNumber: 1,
                    chapters: [
                      {
                        id: 6,
                        volumeId: 6,
                        minNumber: 1,
                        sortOrder: 1,
                        title: rtlBookTitle,
                        titleName: rtlBookTitle,
                        pages: 2,
                        pagesRead: latestChapterUpload(6)?.pageNum ?? 0,
                        format: 3,
                        files: [{ id: 7, format: 3, extension: '.epub', bytes: rtlEpub.length }],
                      },
                    ],
                  },
                ],
              }
            : isVerticalBook
              ? {
                  volumes: [
                    {
                      id: 7,
                      number: 1,
                      minNumber: 1,
                      chapters: [
                        {
                          id: 7,
                          volumeId: 7,
                          minNumber: 1,
                          sortOrder: 1,
                          title: verticalBookTitle,
                          titleName: verticalBookTitle,
                          pages: 2,
                          pagesRead: latestChapterUpload(7)?.pageNum ?? 0,
                          format: 3,
                          files: [
                            { id: 8, format: 3, extension: '.epub', bytes: verticalEpub.length },
                          ],
                        },
                      ],
                    },
                  ],
                }
              : isMultiEpub
                ? {
                    volumes: [
                      {
                        id: 8,
                        number: 1,
                        minNumber: 1,
                        chapters: [
                          {
                            id: 8,
                            volumeId: 8,
                            minNumber: 1,
                            sortOrder: 1,
                            title: multiEpubChapterTitle,
                            titleName: multiEpubChapterTitle,
                            pages: 4,
                            pagesRead: 0,
                            format: 3,
                            files: [
                              {
                                id: 9,
                                format: 3,
                                extension: '.epub',
                                pages: 2,
                                bytes: epub.length,
                                filePath: `/books/MultiEpub/${multiEpubPrimaryFileName}`,
                              },
                              {
                                id: 10,
                                format: 3,
                                extension: '.epub',
                                pages: 2,
                                bytes: multiEpubSibling.length,
                                filePath: `/books/MultiEpub/${multiEpubSiblingFileName}`,
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  }
                : isMixedFormat
                  ? {
                      volumes: [
                        {
                          id: 4,
                          number: 1,
                          minNumber: 1,
                          chapters: [
                            {
                              id: 4,
                              volumeId: 4,
                              minNumber: 1,
                              sortOrder: 1,
                              title: mixedFormatVolumeOneTitle,
                              titleName: mixedFormatVolumeOneTitle,
                              pages: 320,
                              pagesRead: 12,
                              format: 3,
                              lastReadingProgressUtc: '2026-09-06T10:00:00Z',
                              files: [
                                {
                                  id: 4,
                                  format: 3,
                                  extension: '.epub',
                                  pages: 12,
                                  bytes: epub.length,
                                  filePath: '/books/Mixed/Volume-1.epub',
                                },
                                {
                                  id: 5,
                                  format: 4,
                                  extension: '.pdf',
                                  pages: 308,
                                  bytes: 8400000,
                                  filePath: '/books/Mixed/Volume-1-Scan.pdf',
                                },
                              ],
                            },
                          ],
                        },
                        {
                          id: 5,
                          number: 2,
                          minNumber: 2,
                          chapters: [
                            {
                              id: 5,
                              volumeId: 5,
                              minNumber: 2,
                              sortOrder: 2,
                              title: mixedFormatVolumeTwoTitle,
                              titleName: mixedFormatVolumeTwoTitle,
                              pages: 2,
                              pagesRead: 0,
                              format: 3,
                              files: [
                                {
                                  id: 6,
                                  format: 3,
                                  extension: '.epub',
                                  pages: 2,
                                  bytes: epub.length,
                                  filePath: '/books/Mixed/Volume-2.epub',
                                },
                              ],
                            },
                          ],
                        },
                      ],
                    }
                  : (() => {
                      const volumes = [
                        {
                          id: 1,
                          number: 1,
                          minNumber: 1,
                          chapters: [
                            {
                              id: 1,
                              volumeId: 1,
                              minNumber: 1,
                              sortOrder: 1,
                              title: chapterTitle,
                              titleName: chapterTitle,
                              pages: 2,
                              pagesRead: volumeOnePagesRead,
                              format: 3,
                              files: [{ id: 1, format: 3, extension: '.epub', bytes: epub.length }],
                            },
                          ],
                        },
                        {
                          id: 2,
                          number: 2,
                          minNumber: 2,
                          chapters: [
                            {
                              id: 2,
                              volumeId: 2,
                              minNumber: 2,
                              sortOrder: 2,
                              title: volumeTwoTitle,
                              titleName: volumeTwoTitle,
                              pages: 2,
                              pagesRead: volumeTwoPagesRead,
                              format: 3,
                              files: [{ id: 2, format: 3, extension: '.epub', bytes: epub.length }],
                            },
                          ],
                        },
                      ];
                      if (includeExtraChapter) {
                        volumes.push({
                          id: 3,
                          number: 3,
                          minNumber: 3,
                          chapters: [
                            {
                              id: 3,
                              volumeId: 3,
                              minNumber: 3,
                              sortOrder: 3,
                              title: extraChapterTitle,
                              titleName: extraChapterTitle,
                              pages: 2,
                              pagesRead: 0,
                              format: 3,
                              files: [{ id: 3, format: 3, extension: '.epub', bytes: epub.length }],
                            },
                          ],
                        });
                      }
                      return { volumes };
                    })();
        break;
      }
      case '/api/Series/metadata': {
        seriesMetadataRequests += 1;
        const seriesId = Number(requestUrl.searchParams.get('seriesId') || '1');
        if (!Number.isInteger(seriesId) || seriesId <= 0) {
          response.writeHead(400).end();
          return;
        }
        if (
          seriesId !== 1 &&
          !(secondaryBook && seriesId === 2) &&
          !(includeMixedFormatSeries && seriesId === 3) &&
          !(includeLayoutBooks && (seriesId === 4 || seriesId === 5)) &&
          !(includeMultiEpubSeries && seriesId === 6)
        ) {
          response.writeHead(404).end();
          return;
        }
        body = {
          id: seriesId,
          seriesId,
          summary: seriesMetadata.summary ?? '',
          writers: Array.isArray(seriesMetadata.writers) ? seriesMetadata.writers : [],
        };
        break;
      }
      case '/api/Image/chapter-cover':
      case '/api/Image/volume-cover':
      case '/api/Image/series-cover':
        if (redirectCrossOrigin) {
          coverRedirects += 1;
          response
            .writeHead(302, {
              Location: `${foreignOrigin}${path}${requestUrl.search}`,
            })
            .end();
          return;
        }
        if (redirectSameOrigin) {
          sameOriginCoverRedirects += 1;
          response
            .writeHead(302, {
              Location: '/cdn/Cover%20[Vol.1].png?edition={abc-123}',
            })
            .end();
          return;
        }
        covers += 1;
        response
          .writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': coverPng.length,
          })
          .end(coverPng);
        return;
      case '/cdn/Cover%20[Vol.1].png':
        if (requestUrl.searchParams.get('edition') !== '{abc-123}') {
          notFoundPaths.push(`${path}${requestUrl.search}`);
          response.writeHead(404).end();
          return;
        }
        covers += 1;
        response
          .writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': coverPng.length,
          })
          .end(coverPng);
        return;
      case '/api/Download/chapter': {
        const requestedChapterId = Number.parseInt(
          requestUrl.searchParams.get('chapterId') ?? '',
          10,
        );
        const isCbzChapter = includeMixedFormatSeries && requestedChapterId === 4;
        const isRtlChapter = includeLayoutBooks && requestedChapterId === 6;
        const isVerticalChapter = includeLayoutBooks && requestedChapterId === 7;
        const isMultiEpubDownload = includeMultiEpubSeries && requestedChapterId === 8;
        const downloadPayload = isCbzChapter
          ? mixedFormatArchive
          : isMultiEpubDownload
            ? multiEpubCbz
            : isRtlChapter
              ? rtlEpub
              : isVerticalChapter
                ? verticalEpub
                : epub;
        const downloadContentType = isCbzChapter
          ? 'application/vnd.comicbook+zip'
          : isMultiEpubDownload
            ? 'application/zip'
            : 'application/epub+zip';
        if (redirectCrossOrigin) {
          downloadRedirects += 1;
          response
            .writeHead(302, {
              Location: `${foreignOrigin}/api/Download/chapter${requestUrl.search}`,
            })
            .end();
          return;
        }
        if (holdDownloads) {
          gatedDownloads += 1;
          const prefixLength = Math.min(64, Math.max(1, Math.floor(downloadPayload.length / 4)));
          response.writeHead(200, {
            'Content-Type': downloadContentType,
            'Content-Length': downloadPayload.length,
          });
          response.write(downloadPayload.subarray(0, prefixLength));
          await new Promise((resolveGate) => {
            let nextByteOffset = prefixLength;
            let finished = false;
            const trickleTimer = setInterval(() => {
              if (response.destroyed || response.writableEnded) {
                finish(true);
                return;
              }
              if (nextByteOffset < downloadPayload.length - 1) {
                response.write(downloadPayload.subarray(nextByteOffset, nextByteOffset + 1));
                nextByteOffset += 1;
              }
            }, 1_000);
            const onClose = () => {
              if (!response.writableFinished) finish(true);
            };
            const gate = {
              release: () => finish(false),
              abort: () => finish(true),
            };
            function finish(cancelled) {
              if (finished) return;
              finished = true;
              clearInterval(trickleTimer);
              response.off('close', onClose);
              request.socket?.off('close', onClose);
              pendingDownloadGates.delete(gate);
              if (cancelled || response.destroyed) {
                cancelledDownloads += 1;
                if (!response.destroyed && !response.writableEnded) {
                  response.destroy();
                }
              } else if (!response.writableEnded) {
                downloads += 1;
                if (isCbzChapter) cbzDownloads += 1;
                response.end(downloadPayload.subarray(nextByteOffset));
              }
              resolveGate();
            }
            pendingDownloadGates.add(gate);
            response.once('close', onClose);
            request.socket?.once('close', onClose);
          });
          return;
        }
        if (redirectSameOrigin) {
          sameOriginDownloadRedirects += 1;
          const location = isCbzChapter
            ? '/cdn/Mixed%20[Vol.1].cbz?edition={abc-123}'
            : isMultiEpubDownload
              ? '/cdn/MultiEpub%20[Ch.8].cbz?edition={abc-123}'
              : isRtlChapter || isVerticalChapter
                ? `/cdn/Book%20[Vol.1].epub?edition={abc-123}&chapterId=${requestedChapterId}`
                : '/cdn/Book%20[Vol.1].epub?edition={abc-123}';
          response
            .writeHead(302, {
              Location: location,
            })
            .end();
          return;
        }
        downloads += 1;
        if (isCbzChapter) cbzDownloads += 1;
        response
          .writeHead(200, {
            'Content-Type': downloadContentType,
            'Content-Length': downloadPayload.length,
            ...(isCbzChapter
              ? { 'Content-Disposition': 'attachment; filename="Volume-1.cbz"' }
              : {}),
          })
          .end(downloadPayload);
        return;
      }
      case '/cdn/Mixed%20[Vol.1].cbz':
        if (requestUrl.searchParams.get('edition') !== '{abc-123}') {
          notFoundPaths.push(`${path}${requestUrl.search}`);
          response.writeHead(404).end();
          return;
        }
        downloads += 1;
        cbzDownloads += 1;
        response
          .writeHead(200, {
            'Content-Type': 'application/vnd.comicbook+zip',
            'Content-Length': mixedFormatArchive.length,
            'Content-Disposition': 'attachment; filename="Volume-1.cbz"',
          })
          .end(mixedFormatArchive);
        return;
      case '/cdn/Book%20[Vol.1].epub': {
        if (requestUrl.searchParams.get('edition') !== '{abc-123}') {
          notFoundPaths.push(`${path}${requestUrl.search}`);
          response.writeHead(404).end();
          return;
        }
        const cdnChapterId = Number.parseInt(requestUrl.searchParams.get('chapterId') ?? '', 10);
        const cdnPayload =
          includeLayoutBooks && cdnChapterId === 6
            ? rtlEpub
            : includeLayoutBooks && cdnChapterId === 7
              ? verticalEpub
              : epub;
        downloads += 1;
        response
          .writeHead(200, {
            'Content-Type': 'application/epub+zip',
            'Content-Length': cdnPayload.length,
          })
          .end(cdnPayload);
        return;
      }
      case '/cdn/MultiEpub%20[Ch.8].cbz':
        if (!includeMultiEpubSeries || requestUrl.searchParams.get('edition') !== '{abc-123}') {
          notFoundPaths.push(`${path}${requestUrl.search}`);
          response.writeHead(404).end();
          return;
        }
        downloads += 1;
        response
          .writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Length': multiEpubCbz.length,
          })
          .end(multiEpubCbz);
        return;
      case '/api/Reader/get-progress': {
        const requestedChapterId = Number.parseInt(
          requestUrl.searchParams.get('chapterId') ?? '',
          10,
        );
        if (remoteProgressOverrides.has(requestedChapterId)) {
          body = remoteProgressOverrides.get(requestedChapterId);
        } else if (requestedChapterId === 3) {
          body = latestChapterUpload(3) ?? {
            libraryId: 1,
            seriesId: 2,
            volumeId: 3,
            chapterId: 3,
            pageNum: 0,
          };
        } else if (
          includeMixedFormatSeries &&
          (requestedChapterId === 4 || requestedChapterId === 5)
        ) {
          body = {
            libraryId: 1,
            seriesId: 3,
            volumeId: requestedChapterId,
            chapterId: requestedChapterId,
            pageNum: 0,
          };
        } else if (includeLayoutBooks && (requestedChapterId === 6 || requestedChapterId === 7)) {
          body = latestChapterUpload(requestedChapterId) ?? {
            libraryId: 1,
            seriesId: requestedChapterId === 6 ? 4 : 5,
            volumeId: requestedChapterId,
            chapterId: requestedChapterId,
            pageNum: 0,
          };
        } else if (includeMultiEpubSeries && requestedChapterId === 8) {
          body = {
            libraryId: 1,
            seriesId: 6,
            volumeId: 8,
            chapterId: 8,
            pageNum: 0,
          };
        } else if (Number.isFinite(requestedChapterId) && requestedChapterId > 0) {
          body = latestChapterUpload(requestedChapterId) ?? {
            ...emptyProgress,
            volumeId: requestedChapterId,
            chapterId: requestedChapterId,
          };
        } else {
          body = uploads.at(-1) ?? emptyProgress;
        }
        break;
      }
      case '/api/Reader/progress': {
        let json = '';
        for await (const chunk of request) json += chunk;
        if (nextProgressUploadFailureStatus !== null) {
          const status = nextProgressUploadFailureStatus;
          nextProgressUploadFailureStatus = null;
          response
            .writeHead(status, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({}));
          return;
        }
        if (failProgressUploads) {
          failedProgressUploads += 1;
          response.writeHead(503).end();
          return;
        }
        try {
          uploads.push(JSON.parse(json));
          body = {};
        } catch {
          response.writeHead(400).end();
          return;
        }
        break;
      }
      default:
        notFoundPaths.push(path);
        response.writeHead(404).end();
        return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  epub = createJourneyEpub(`http://127.0.0.1:${port}/hostile`);
  multiEpubSibling = createJourneyEpub(`http://127.0.0.1:${port}/hostile`, {
    title: 'Sample Lorem Ipsum Sibling',
  });
  multiEpubCbz = makeStoredZip([
    [multiEpubPrimaryFileName, epub],
    [multiEpubSiblingFileName, multiEpubSibling],
  ]);
  rtlEpub = createJourneyEpub(null, { layout: 'rtl', title: rtlBookTitle });
  verticalEpub = createJourneyEpub(null, { layout: 'vertical-rl', title: verticalBookTitle });
  mixedFormatArchive = createJourneyChapterArchive(epub);
  return {
    port,
    foreignPort,
    uploads,
    get downloads() {
      return downloads;
    },
    get cbzDownloads() {
      return cbzDownloads;
    },
    get failedProgressUploads() {
      return failedProgressUploads;
    },
    get gatedDownloads() {
      return gatedDownloads;
    },
    get cancelledDownloads() {
      return cancelledDownloads;
    },
    get covers() {
      return covers;
    },
    get coverRedirects() {
      return coverRedirects;
    },
    get downloadRedirects() {
      return downloadRedirects;
    },
    get sameOriginCoverRedirects() {
      return sameOriginCoverRedirects;
    },
    get sameOriginDownloadRedirects() {
      return sameOriginDownloadRedirects;
    },
    get foreignAuthHeaders() {
      return foreignAuthHeaders;
    },
    get requestCount() {
      return requestCount;
    },
    get inFlightRequests() {
      return inFlightRequests;
    },
    get seriesListRequests() {
      return seriesListRequests;
    },
    get seriesDetailRequests() {
      return seriesDetailRequests;
    },
    get seriesMetadataRequests() {
      return seriesMetadataRequests;
    },
    offlineRequests,
    hostileRequests,
    notFoundPaths,
    foreignRequests,
    setOffline(value) {
      offline = value;
    },
    setCrossOriginRedirects(value) {
      redirectCrossOrigin = value;
    },
    setSameOriginRedirects(value) {
      redirectSameOrigin = value;
    },
    setGateDownloads(value) {
      holdDownloads = value;
    },
    setSecondaryBook(value) {
      secondaryBook = value;
    },
    setMixedFormatSeries(enabled) {
      includeMixedFormatSeries = Boolean(enabled);
    },
    setMultiEpubSeries(enabled) {
      includeMultiEpubSeries = Boolean(enabled);
    },
    setLayoutBooks(enabled) {
      includeLayoutBooks = Boolean(enabled);
    },
    setFailProgressUploads(enabled) {
      failProgressUploads = Boolean(enabled);
    },
    setRemoteProgress(chapterId, progress) {
      if (chapterId == null) {
        remoteProgressOverrides.clear();
        return;
      }
      const numericChapterId = Number(chapterId);
      if (!progress) {
        remoteProgressOverrides.delete(numericChapterId);
        return;
      }
      remoteProgressOverrides.set(numericChapterId, {
        libraryId: 1,
        seriesId: 1,
        volumeId: numericChapterId,
        chapterId: numericChapterId,
        ...progress,
      });
    },
    releaseDownloads() {
      for (const gate of [...pendingDownloadGates]) gate.release();
    },
    setChapterTitle(nextTitle) {
      chapterTitle = nextTitle;
    },
    setExtraChapter(enabled) {
      includeExtraChapter = Boolean(enabled);
    },
    setSeriesMetadata(nextMetadata = { summary: '', writers: [] }) {
      seriesMetadata = {
        summary: typeof nextMetadata.summary === 'string' ? nextMetadata.summary : '',
        writers: Array.isArray(nextMetadata.writers) ? nextMetadata.writers : [],
      };
    },
    setRemoteProgressOverride(chapterId, progress) {
      if (progress == null) {
        remoteProgressOverrides.delete(chapterId);
      } else {
        remoteProgressOverrides.set(chapterId, progress);
      }
    },
    setNextProgressUploadStatus(status) {
      nextProgressUploadFailureStatus = status == null ? null : Number(status);
    },
    close() {
      for (const gate of [...pendingDownloadGates]) gate.abort();
      server.close();
      foreignServer.close();
    },
  };
}

const click = (selector) => `(() => {
  const button = document.querySelector(${JSON.stringify(selector)});
  if (!button || button.disabled) return false;
  button.click();
  return true;
})()`;

const chapter = (number) => `Array.from(document.querySelectorAll('iframe')).some(
  frame => frame.contentDocument?.querySelector('h1')?.textContent === 'Chapter ${number}'
)`;

export const settledChapter = (number) =>
  `(${chapter(number)}) && document.title.includes('Chapter ${number} ·')`;

export const chapterPosition = (number) => `(() => {
  const frame = Array.from(document.querySelectorAll('iframe')).find(
    candidate => candidate.contentDocument?.querySelector('h1')?.textContent === 'Chapter ${number}'
  );
  const doc = frame?.contentDocument;
  const win = frame?.contentWindow;
  if (!doc || !win) return null;
  const container = frame.closest('.epub-container');
  const containerRect = container?.getBoundingClientRect();
  const frameRect = frame.getBoundingClientRect();
  const rootStyle = win.getComputedStyle?.(doc.documentElement);
  const bodyStyle = win.getComputedStyle?.(doc.body);
  const containerStyle = container ? window.getComputedStyle?.(container) : null;
  const writingMode = (
    bodyStyle?.writingMode ||
    rootStyle?.writingMode ||
    doc.body.style?.writingMode ||
    doc.documentElement.style?.writingMode ||
    'horizontal-tb'
  ).toLowerCase();
  const isVerticalRl = writingMode.includes('vertical-rl');
  const direction = (
    (isVerticalRl ? 'rtl' : '') ||
    bodyStyle?.direction ||
    rootStyle?.direction ||
    doc.body.getAttribute('dir') ||
    doc.documentElement.getAttribute('dir') ||
    containerStyle?.direction ||
    container?.getAttribute?.('dir') ||
    'ltr'
  ).toLowerCase();
  const isRtl = isVerticalRl || direction === 'rtl';
  const width = Math.max(
    1,
    container?.clientWidth ||
      doc.body.clientWidth ||
      doc.documentElement.clientWidth ||
      frame.clientWidth ||
      win.innerWidth,
  );
  const height = Math.max(
    1,
    container?.clientHeight || doc.documentElement.clientHeight || frame.clientHeight || win.innerHeight,
  );
  const viewportLeft = containerRect?.left ?? 0;
  const viewportTop = containerRect?.top ?? 0;
  const viewportRight = containerRect?.right ?? width;
  const viewportBottom = containerRect?.bottom ?? height;
  const scrollLeftCandidates = [
    container?.scrollLeft ?? 0,
    win.scrollX ?? 0,
    doc.scrollingElement?.scrollLeft ?? 0,
    doc.body.scrollLeft ?? 0,
  ];
  const scrollTopCandidates = [
    container?.scrollTop ?? 0,
    win.scrollY ?? 0,
    doc.scrollingElement?.scrollTop ?? 0,
    doc.body.scrollTop ?? 0,
  ];
  const verticalOffset = Math.max(
    0,
    containerRect && frameRect.height > 0 ? containerRect.top - frameRect.top : 0,
    ...scrollTopCandidates,
  );
  const horizontalOffset = isRtl
    ? Math.max(
        0,
        containerRect && frameRect.width > 0 ? frameRect.right - containerRect.right : 0,
        ...scrollLeftCandidates.map(value => (value < 0 ? -value : 0)),
      )
    : Math.max(
        0,
        containerRect ? containerRect.left - frameRect.left : 0,
        ...scrollLeftCandidates,
      );
  const useVerticalAxis =
    isVerticalRl &&
    (verticalOffset > 0 ||
      ((container?.scrollHeight ?? 0) > height + 1 && horizontalOffset === 0) ||
      (frameRect.height > height + 1 && horizontalOffset === 0));
  const paragraphs = Array.from(doc.body.children).filter(element => element.localName === 'p');
  const visibleParagraphIndex = paragraphs.findIndex(paragraph =>
    Array.from(paragraph.getClientRects()).some(rect =>
      frameRect.left + rect.right > viewportLeft &&
      frameRect.left + rect.left < viewportRight &&
      frameRect.top + rect.bottom > viewportTop &&
      frameRect.top + rect.top < viewportBottom
    )
  ) + 1;
  const progress = Number(document.querySelector('.reader-progress')?.getAttribute('aria-valuenow'));
  return {
    chapter: ${number},
    pageIndex: useVerticalAxis
      ? Math.max(0, Math.round(verticalOffset / height))
      : Math.max(0, Math.round(horizontalOffset / width)),
    paragraphIndex: visibleParagraphIndex,
    passage: paragraphs[visibleParagraphIndex - 1]?.textContent?.trim().replace(/\\s+/g, ' ').slice(0, 80) ?? '',
    progress: Number.isFinite(progress) ? progress : null,
  };
})()`;

export function isLaterChapterPosition(start, position) {
  return Boolean(
    start &&
    position &&
    position.chapter === start.chapter &&
    position.paragraphIndex > 0 &&
    (position.pageIndex > start.pageIndex ||
      position.paragraphIndex > start.paragraphIndex ||
      position.passage !== start.passage),
  );
}

export function isSameChapterPosition(expected, actual) {
  return Boolean(
    expected &&
    actual &&
    expected.chapter === actual.chapter &&
    expected.pageIndex === actual.pageIndex &&
    expected.paragraphIndex === actual.paragraphIndex &&
    expected.passage === actual.passage &&
    expected.progress === actual.progress,
  );
}

function formatChapterPositionForDiagnostics(position) {
  if (!position) return 'none';
  return `page=${position.pageIndex ?? 'null'}, paragraph=${position.paragraphIndex ?? 'null'}, progress=${position.progress ?? 'null'}`;
}

export async function waitForStableMidChapterPosition(
  web,
  number,
  start,
  { layout = null, timeoutMs, pollMs } = {},
) {
  let candidate = null;
  let consecutiveSamples = 0;
  let lastPosition = null;
  const layoutLabel = layout ? ` (${layout} layout)` : '';
  try {
    return await waitFor(
      `stable mid-chapter position in chapter ${number}${layoutLabel}`,
      async () => {
        const position = await web.evaluate(chapterPosition(number));
        lastPosition = position ?? null;
        if (
          !isLaterChapterPosition(start, position) ||
          position.progress === null ||
          position.progress < start.progress ||
          position.progress >= 100
        ) {
          candidate = null;
          consecutiveSamples = 0;
          return false;
        }
        if (isSameChapterPosition(candidate, position)) {
          consecutiveSamples += 1;
        } else {
          candidate = position;
          consecutiveSamples = 1;
        }
        return consecutiveSamples >= 4 ? position : false;
      },
      { timeoutMs, pollMs },
    );
  } catch (cause) {
    throw new Error(
      `Timed out waiting for stable mid-chapter position in chapter ${number}${layoutLabel}; initial: ${formatChapterPositionForDiagnostics(start)}; last sampled: ${formatChapterPositionForDiagnostics(lastPosition)}.`,
      { cause },
    );
  }
}

export async function waitForStableChapterPosition(
  web,
  number,
  expected,
  { layout = null, timeoutMs, pollMs } = {},
) {
  let consecutiveSamples = 0;
  let lastPosition = null;
  const layoutLabel = layout ? ` (${layout} layout)` : '';
  try {
    return await waitFor(
      `stable restored position in chapter ${number}${layoutLabel}`,
      async () => {
        const position = await web.evaluate(chapterPosition(number));
        lastPosition = position ?? null;
        consecutiveSamples = isSameChapterPosition(expected, position) ? consecutiveSamples + 1 : 0;
        return consecutiveSamples >= 4 ? position : false;
      },
      { timeoutMs, pollMs },
    );
  } catch (cause) {
    throw new Error(
      `Timed out waiting for stable restored position in chapter ${number}${layoutLabel}; expected: ${formatChapterPositionForDiagnostics(expected)}; last sampled: ${formatChapterPositionForDiagnostics(lastPosition)}.`,
      { cause },
    );
  }
}

export async function waitForStablePassageUpload(
  uploads,
  startIndex,
  expectedPath,
  expectedPageNum = 1,
) {
  let previousPayload = null;
  let consecutiveSamples = 0;
  try {
    return await waitFor('stable upload of the expected passage', () => {
      const progress = uploads.slice(startIndex).at(-1);
      if (
        !progress ||
        progress.chapterId !== 1 ||
        progress.pageNum !== expectedPageNum ||
        typeof progress.bookScrollId !== 'string' ||
        !progress.bookScrollId.includes(expectedPath) ||
        progress.bookScrollId.includes('/DocFragment[')
      ) {
        previousPayload = null;
        consecutiveSamples = 0;
        return false;
      }
      const payload = JSON.stringify(progress);
      consecutiveSamples = payload === previousPayload ? consecutiveSamples + 1 : 1;
      previousPayload = payload;
      return consecutiveSamples >= 4 ? progress : false;
    });
  } catch (cause) {
    const recentUploads = uploads.slice(startIndex).slice(-5);
    throw new Error(
      `Timed out waiting for a stable chapter 1 upload at ${expectedPath} on page ${expectedPageNum}; recent uploads: ${JSON.stringify(recentUploads)}.`,
      { cause },
    );
  }
}

export async function waitForStableCompletionUpload(uploads, startIndex, totalPages = 2) {
  let previousPayload = null;
  let consecutiveSamples = 0;
  return waitFor('stable final-page completion upload', () => {
    const progress = uploads.slice(startIndex).at(-1);
    if (
      !progress ||
      progress.chapterId !== 1 ||
      progress.pageNum !== totalPages ||
      typeof progress.bookScrollId !== 'string' ||
      !progress.bookScrollId.startsWith('//body/p[')
    ) {
      previousPayload = null;
      consecutiveSamples = 0;
      return false;
    }
    const payload = JSON.stringify(progress);
    consecutiveSamples = payload === previousPayload ? consecutiveSamples + 1 : 1;
    previousPayload = payload;
    return consecutiveSamples >= 4 ? progress : false;
  });
}

export const chapterIsolated = (number) => `(() => {
  const frame = Array.from(document.querySelectorAll('iframe')).find(
    candidate => candidate.contentDocument?.querySelector('h1')?.textContent === 'Chapter ${number}'
  );
  if (!frame || frame.getAttribute('sandbox') !== 'allow-same-origin') return false;
  const doc = frame.contentDocument;
  const csp = doc?.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '';
  if (
    !csp.includes("connect-src 'none'") ||
    !csp.includes("script-src 'none'") ||
    !csp.includes("form-action 'none'") ||
    !csp.includes("img-src 'self' data: blob:") ||
    !csp.includes("media-src 'self' data: blob:")
  ) {
    return false;
  }
  const auditedMarkup = doc.documentElement.cloneNode(true);
  // Confirmable external destinations are stored as inert metadata until the reader asks to open them.
  for (const link of auditedMarkup.querySelectorAll('a[role="link"][data-turnleaf-external-href]')) {
    if (link.hasAttribute('href') || link.hasAttribute('xlink:href') || link.hasAttribute('target')) return false;
    link.removeAttribute('data-turnleaf-external-href');
  }
  return !auditedMarkup.outerHTML.includes('/hostile/');
})()`;

function assertNoHostileRequests(fixture, stage) {
  if (fixture.hostileRequests.length > 0) {
    throw new Error(
      `Turnleaf leaked hostile EPUB subresource requests while ${stage}: ${fixture.hostileRequests.join(', ')}.`,
    );
  }
}

export const installCspMonitor = `(() => {
  if (!window.__turnleafCspViolations) {
    window.__turnleafCspViolations = [];
    window.__turnleafBlockedHostileCsp = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      const directive = String(event.effectiveDirective ?? '');
      const blocked = String(event.blockedURI ?? '');
      const entry = \`\${directive}:\${blocked}\`;
      if (blocked.includes('/hostile/') || entry === 'script-src-attr:inline') {
        window.__turnleafBlockedHostileCsp.push(entry);
        return;
      }
      window.__turnleafCspViolations.push(entry);
    });
  }
  return true;
})()`;

export const styledChapter = (number) => `(async () => {
  if ((window.__turnleafCspViolations?.length ?? 0) > 0) {
    throw new Error('CSP violations: ' + window.__turnleafCspViolations.join(', '));
  }
  const matchesBorderPx = (value, expected, dpr) => {
    const parsed = Number.parseFloat(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return false;
    const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    const candidates = [
      expected,
      Math.floor(expected * scale) / scale,
      Math.round(expected * scale) / scale,
    ];
    return candidates.some((candidate) => Math.abs(parsed - candidate) <= 0.02);
  };
  for (const frame of document.querySelectorAll('iframe')) {
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    const heading = doc?.querySelector('h1');
    const lead = doc?.querySelector('p.lead');
    if (!doc || !win || heading?.textContent !== 'Chapter ${number}' || !lead) continue;
    const headingStyle = win.getComputedStyle(heading);
    const leadStyle = win.getComputedStyle(lead);
    if (
      !matchesBorderPx(headingStyle.borderBottomWidth, 2, win.devicePixelRatio) ||
      !matchesBorderPx(leadStyle.borderLeftWidth, 3, win.devicePixelRatio) ||
      headingStyle.borderBottomColor !== 'rgb(180, 83, 9)' ||
      leadStyle.borderLeftColor !== 'rgb(180, 83, 9)' ||
      !headingStyle.fontFamily.includes('TurnleafSample')
    ) {
      return false;
    }
    await doc.fonts.ready;
    await doc.fonts.load('16px TurnleafSample');
    const fontLoaded = Array.from(doc.fonts).some(
      (face) =>
        face.family.replace(/['"]/g, '') === 'TurnleafSample' && face.status === 'loaded',
    );
    if (!fontLoaded) return false;
    const localAudio = doc.querySelector('#local-audio');
    const embeddedAudio = doc.querySelector('#embedded-audio');
    if (localAudio || embeddedAudio) {
      if (
        !localAudio ||
        !embeddedAudio ||
        !localAudio.getAttribute('src')?.startsWith('blob:') ||
        !embeddedAudio.getAttribute('src')?.startsWith('data:audio/wav;base64,') ||
        localAudio.error !== null ||
        embeddedAudio.error !== null ||
        localAudio.readyState < 1 ||
        embeddedAudio.readyState < 1
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
})()`;

export const chapterLinkClick = (number, selector) => `(() => {
  const frame = Array.from(document.querySelectorAll('iframe')).find(
    candidate => candidate.contentDocument?.querySelector('h1')?.textContent === 'Chapter ${number}'
  );
  const link = frame?.contentDocument?.querySelector(${JSON.stringify(selector)});
  if (!link) return false;
  link.click();
  return true;
})()`;

export const excursionControlsVisible = `Boolean(
  document.querySelector('[aria-label="Reading excursion controls"]')
)`;

export async function followChapterLinkExcursion(web, fromChapter, selector, toChapter) {
  await waitFor(`activate Chapter ${fromChapter} link ${selector}`, () =>
    web.evaluate(chapterLinkClick(fromChapter, selector)),
  );
  await waitFor(`Chapter ${toChapter} link excursion landing`, async () => {
    return (
      (await web.evaluate(settledChapter(toChapter))) &&
      (await web.evaluate(excursionControlsVisible))
    );
  });
}

export async function returnFromExcursion(web, targetChapter) {
  await waitFor('activate Return from reading excursion', () =>
    web.evaluate(click('[aria-label="Reading excursion controls"] button[aria-label^="Return"]')),
  );
  await waitFor(`return from excursion to Chapter ${targetChapter}`, async () => {
    return (
      (await web.evaluate(settledChapter(targetChapter))) &&
      !(await web.evaluate(excursionControlsVisible))
    );
  });
}

export async function stepBackToChapter(web, targetChapter) {
  await waitFor('activate Previous page control', () =>
    web.evaluate(click('[aria-label="Previous page"]')),
  );
  await waitFor(`step back to Chapter ${targetChapter}`, () =>
    web.evaluate(settledChapter(targetChapter)),
  );
}

export async function setReaderFontSize(web, number, px) {
  const appearanceButton = '[aria-label="Text, reading appearance"]';
  await waitFor('open reading appearance control', async () => {
    if (await web.evaluate(click(appearanceButton))) return true;
    await web.evaluate(click('[aria-label="Show reading controls"]'));
    return false;
  });
  await waitFor('text size slider', () =>
    web.evaluate(`Boolean(document.querySelector('#reader-appearance [aria-label="Text size"]'))`),
  );
  await web.evaluate(`(() => {
    const slider = document.querySelector('#reader-appearance [aria-label="Text size"]');
    if (!slider) return false;
    slider.value = ${JSON.stringify(String(px))};
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
    return slider.value === ${JSON.stringify(String(px))};
  })()`);
  await waitFor(`${px}px appearance applied in Chapter ${number}`, () =>
    web.evaluate(`Array.from(document.querySelectorAll('iframe')).some(frame => {
      if (frame.contentDocument?.querySelector('h1')?.textContent !== 'Chapter ${number}') return false;
      const paragraph = frame.contentDocument.querySelector('p');
      return paragraph && frame.contentWindow.getComputedStyle(paragraph).fontSize === '${px}px';
    })`),
  );
  await waitFor('close reading appearance panel', () =>
    web.evaluate(click('[aria-label="Close reading appearance"]')),
  );
}

async function settleImmersiveChapterLayout(web, number) {
  await web.evaluate(click('[aria-label="Hide reading controls"]'));
  let stableSamples = 0;
  let lastState;
  try {
    await waitFor(`settled immersive layout in Chapter ${number}`, async () => {
      lastState = await web.evaluate(`(() => {
        const viewport = document.querySelector('.epub-container');
        const frame = viewport?.querySelector('iframe');
        const shell = viewport?.closest('.reader-shell');
        return {
          heading: frame?.contentDocument?.querySelector('h1')?.textContent ?? null,
          viewportTop: shell?.style.getPropertyValue('--reader-viewport-top') ?? null,
          frameHeight: frame?.getBoundingClientRect().height ?? null,
          viewportHeight: viewport?.getBoundingClientRect().height ?? null,
          runningAnimations: viewport?.querySelector('.epub-view')?.getAnimations()
            .filter(animation => animation.playState === 'running').length ?? null,
        };
      })()`);
      const settled = Boolean(
        lastState?.heading === `Chapter ${number}` &&
        !lastState.viewportTop &&
        Math.abs(lastState.frameHeight - lastState.viewportHeight) <= 2 &&
        !lastState.runningAnimations,
      );
      stableSamples = settled ? stableSamples + 1 : 0;
      return stableSamples >= 4;
    });
  } catch (error) {
    throw new Error(`${error.message} Last layout: ${JSON.stringify(lastState)}`, { cause: error });
  }
}

export async function jumpViaContents(web, label) {
  await waitFor('open table of contents', async () => {
    if (await web.evaluate(click('[aria-label="Contents"]'))) return true;
    await web.evaluate(click('[aria-label="Show reading controls"]'));
    return false;
  });
  await waitFor(`select ${label} in Contents`, () =>
    web.evaluate(`(() => {
      const target = Array.from(document.querySelectorAll('#reader-contents button')).find(
        button => !button.disabled && button.textContent?.trim() === ${JSON.stringify(label)}
      );
      if (!target) return false;
      target.click();
      return true;
    })()`),
  );
}

export async function triggerManualReaderSync(web) {
  await waitFor('trigger toolbar manual sync', async () => {
    if (await web.evaluate(click('[data-reader-focus="sync-latest"]'))) return true;
    await web.evaluate(click('[aria-label="Show reading controls"]'));
    return false;
  });
}

export async function turnUntilChapter(web, number) {
  const targetChapter = chapter(number);
  for (let turn = 0; turn < 20; turn += 1) {
    if (await web.evaluate(targetChapter)) return;
    const previousProgress = await web.evaluate(
      "Number(document.querySelector('.reader-progress')?.getAttribute('aria-valuenow'))",
    );
    if (!(await web.evaluate(click('[aria-label="Next page"]')))) {
      throw new Error('The next-page control is unavailable.');
    }
    await waitFor(`chapter ${number} page turn`, async () => {
      if (await web.evaluate(targetChapter)) return true;
      const nextProgress = await web.evaluate(
        "Number(document.querySelector('.reader-progress')?.getAttribute('aria-valuenow'))",
      );
      return Number.isFinite(previousProgress) && nextProgress > previousProgress;
    });
  }
  throw new Error(`Could not reach chapter ${number} after 20 page turns.`);
}

export async function turnUntilMidChapter(web, number, initialPosition = null) {
  const positionExpression = chapterPosition(number);
  let previous = initialPosition;
  for (let turn = 0; turn < 20; turn += 1) {
    previous ??= await web.evaluate(positionExpression);
    if (!previous || previous.paragraphIndex < 1) {
      throw new Error(`Could not inspect the visible passage in chapter ${number}.`);
    }
    const previousTitle = await web.evaluate('document.title');
    if (!(await web.evaluate(click('[aria-label="Next page"]')))) {
      throw new Error('The next-page control is unavailable.');
    }
    const next = await waitFor(`a reported later page in chapter ${number}`, async () => {
      // The column transform can move a paragraph before the reader reports the page turn.
      const reportedPageChanged = await web.evaluate(
        `(${settledChapter(number)}) && document.title !== ${JSON.stringify(previousTitle)}`,
      );
      if (!reportedPageChanged) return false;
      const position = await web.evaluate(positionExpression);
      return isLaterChapterPosition(previous, position) ? position : false;
    });
    if (isLaterChapterPosition(previous, next)) return next;
    previous = next;
  }
  throw new Error(`Could not reach a later page in chapter ${number} after 20 page turns.`);
}

export async function turnUntilBookEnd(web) {
  const progressExpression =
    "Number(document.querySelector('.reader-progress')?.getAttribute('aria-valuenow'))";
  for (let turn = 0; turn < 30; turn += 1) {
    const currentProgress = await web.evaluate(progressExpression);
    if (currentProgress === 100) return 100;
    if (!(await web.evaluate(click('[aria-label="Next page"]')))) {
      throw new Error('The next-page control is unavailable.');
    }
    await waitFor('forward progress toward the final page', async () => {
      const nextProgress = await web.evaluate(progressExpression);
      return (
        nextProgress === 100 ||
        (Number.isFinite(currentProgress) &&
          Number.isFinite(nextProgress) &&
          nextProgress > currentProgress)
      );
    });
  }
  const finalProgress = await web.evaluate(progressExpression);
  if (finalProgress === 100) return 100;
  throw new Error(`Could not reach 100% progress after 30 page turns (at ${finalProgress}%).`);
}

export const continueReadingNextVolume = (
  expectedNextTitle = volumeTwoTitle,
  completedTitle = title,
) => `(() => {
  const completedCardVisible = Array.from(document.querySelectorAll('[data-book-open]')).some(
    (button) => (button.getAttribute('aria-label') ?? '').startsWith(${JSON.stringify(`Open ${completedTitle},`)})
  );
  if (completedCardVisible) return false;
  return Array.from(document.querySelectorAll('main [data-continue-reading]')).some((button) => {
    const titleText = button.querySelector('[data-continue-title]')?.textContent?.trim();
    const text = button.textContent ?? '';
    return titleText === ${JSON.stringify(expectedNextTitle)} && text.includes('Next volume');
  });
})()`;

const renderedCover = `(() => {
  const image = document.querySelector('[data-book-open]')?.parentElement?.querySelector('img');
  return Boolean(image && image.complete && image.naturalWidth > 0);
})()`;

const allRenderedCovers = `(() => {
  const cards = Array.from(document.querySelectorAll('[data-book-open]'));
  return cards.length === 2 && cards.every((card) => {
    const image = card.parentElement?.querySelector('img');
    return Boolean(image && image.complete && image.naturalWidth > 0);
  });
})()`;

const retryDownloadReady = `Array.from(document.querySelectorAll('button')).some(
  button => !button.disabled && button.textContent?.trim() === 'Retry download'
)`;

let receivedSignal;

function throwIfInterrupted() {
  if (receivedSignal) throw new Error(`Android reading journey interrupted by ${receivedSignal}.`);
}

function assertRedirectIsolation(fixture) {
  if (fixture.foreignRequests.length > 0 || fixture.foreignAuthHeaders > 0) {
    throw new Error(
      `Cross-origin redirect received ${fixture.foreignRequests.length} request(s) and ${fixture.foreignAuthHeaders} x-api-key header(s).`,
    );
  }
}

export async function readSqliteSeriesFingerprints(web) {
  const response = await web.evaluate(
    `Capacitor.Plugins.CapacitorSQLite.query({
      database: 'turnleaf',
      statement: 'SELECT server_id, series_id, library_id, name, format, pages, pages_read, created, latest_read_date, last_chapter_added_utc, cover_token, updated_at FROM series_fingerprints ORDER BY series_id ASC',
      values: [],
    })`,
  );
  return Array.isArray(response?.values) ? response.values : [];
}

function parseFocusedWindowLines(focusOutput) {
  if (typeof focusOutput !== 'string' || !focusOutput.trim()) {
    return { currentFocus: '', focusedApp: '' };
  }
  const currentFocusMatch = focusOutput.match(/mCurrentFocus=([^\r\n]+)/);
  const focusedAppMatch = focusOutput.match(/mFocusedApp=([^\r\n]+)/);
  return {
    currentFocus: currentFocusMatch ? currentFocusMatch[1].trim() : '',
    focusedApp: focusedAppMatch ? focusedAppMatch[1].trim() : '',
  };
}

export function isExternalPickerFocused(focusOutput, pkg) {
  if (typeof focusOutput !== 'string' || !focusOutput.trim() || !pkg) return false;
  const { currentFocus, focusedApp } = parseFocusedWindowLines(focusOutput);
  if (focusedApp && focusedApp.includes(pkg)) return false;
  const effectiveFocus = currentFocus || focusOutput;
  if (effectiveFocus.includes('null')) return false;
  return !effectiveFocus.includes(pkg);
}

export function isAppWindowFocused(focusOutput, pkg) {
  if (typeof focusOutput !== 'string' || !focusOutput.trim() || !pkg) return false;
  const { currentFocus, focusedApp } = parseFocusedWindowLines(focusOutput);
  if (currentFocus) {
    if (currentFocus.includes('null') || !currentFocus.includes(pkg)) return false;
  }
  if (focusedApp) {
    return focusedApp.includes(pkg);
  }
  return currentFocus ? currentFocus.includes(pkg) : focusOutput.includes(pkg);
}

export function createExternalPickerReturnCheck({
  packageName: pkg,
  readPid: checkPid,
  readFocusedWindow: getFocusedWindow,
  sendBack,
  isReady = () => true,
  backCooldownMs = 1_500,
  now = () => Date.now(),
}) {
  let lastBackSentAt = Number.NEGATIVE_INFINITY;
  return async () => {
    if (!(await checkPid())) return false;
    const focus = await getFocusedWindow();
    if (isExternalPickerFocused(focus, pkg)) {
      const currentTime = now();
      if (currentTime - lastBackSentAt >= backCooldownMs) {
        lastBackSentAt = currentTime;
        await sendBack();
      }
      return false;
    }
    if (!isAppWindowFocused(focus, pkg)) {
      return false;
    }
    return Boolean(await isReady());
  };
}

export function findUiNodeCenterByText(xml, targetText) {
  if (typeof xml !== 'string' || !xml || !targetText) return null;
  const escapedTarget = targetText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const nodePattern = /<node\b[^>]*>/g;
  const textPattern = new RegExp(`\\b(?:text|content-desc)="${escapedTarget}"`);
  for (const match of xml.matchAll(nodePattern)) {
    const tag = match[0];
    if (!textPattern.test(tag)) continue;
    const bounds = /\bbounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(tag);
    if (!bounds) continue;
    const x1 = Number(bounds[1]);
    const y1 = Number(bounds[2]);
    const x2 = Number(bounds[3]);
    const y2 = Number(bounds[4]);
    return {
      x: Math.round((x1 + x2) / 2),
      y: Math.round((y1 + y2) / 2),
    };
  }
  return null;
}

async function readFocusedWindow() {
  try {
    return await adb('shell', 'dumpsys window | grep -E "mCurrentFocus|mFocusedApp"');
  } catch {
    return '';
  }
}

export async function assertLaunchMode(web) {
  const expectedLaunchMode = await web.evaluate(
    "typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'",
  );
  const launchMode = await web.evaluate('document.documentElement.dataset.mode');
  if (launchMode !== expectedLaunchMode) {
    throw new Error(
      `Expected ${String(expectedLaunchMode)} launch mode, received ${String(launchMode)}.`,
    );
  }
}

async function run() {
  const onSignal = (signal) => {
    receivedSignal = signal;
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  let fixture;
  let tunnel;
  let foreignTunnel;
  let web;
  let disabledNetwork = false;
  let previousCaptivePortalSettings;
  let previousAlwaysFinishActivities;
  let pushedSafBackupDevicePath = null;
  let pushedSafBackupLocalDir = null;
  let journeyError;
  let cleanupError;
  let journeyPassed = false;
  try {
    deviceSerial = await resolveDeviceSerial({ emulatorOnly: true });
    throwIfInterrupted();
    fixture = await startFixture({ crossOriginRedirects: true });
    throwIfInterrupted();
    tunnel = `tcp:${fixture.port}`;
    await adb('reverse', tunnel, tunnel);
    foreignTunnel = `tcp:${fixture.foreignPort}`;
    await adb('reverse', foreignTunnel, foreignTunnel);
    throwIfInterrupted();
    await smoke({
      packageName,
      apkPath: process.env.ANDROID_APK_PATH,
      resetData: true,
      serial: deviceSerial,
    });
    throwIfInterrupted();
    web = await connectWebView();
    await web.evaluate(installCspMonitor);
    await waitFor('onboarding', () => web.evaluate("!!document.querySelector('input[type=url]')"));
    await assertLaunchMode(web);
    await web.evaluate(`(() => {
      const fill = (selector, value) => {
        const input = document.querySelector(selector);
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      fill('input[type=url]', 'http://127.0.0.1:${fixture.port}');
      fill('#kavita-auth-key', ${JSON.stringify(key)});
    })()`);
    await waitFor('HTTP consent control', () => web.evaluate(click('input[type=checkbox]')));
    await waitFor('submit onboarding', () => web.evaluate(click('button[type=submit]')));

    await waitFor('catalog book card', () =>
      web.evaluate("Boolean(document.querySelector('[data-book-open]'))"),
    );
    await waitFor('persisted initial series_fingerprints row', async () => {
      const fingerprints = await readSqliteSeriesFingerprints(web);
      return (
        fingerprints.length === 1 &&
        Number(fingerprints[0]?.series_id) === 1 &&
        Number(fingerprints[0]?.pages_read) === 0 &&
        fingerprints[0]?.created === '2026-09-01T00:00:00Z'
      );
    });
    await waitFor('blocked cross-origin cover redirect', () => fixture.coverRedirects >= 1);
    await waitFor('attempt redirected EPUB download', () =>
      web.evaluate(click('[data-book-open]')),
    );
    await waitFor('blocked cross-origin EPUB redirect', () => web.evaluate(retryDownloadReady));
    if (fixture.downloadRedirects !== 1) {
      throw new Error('Expected one cross-origin EPUB redirect check.');
    }
    if (await web.evaluate(renderedCover)) {
      throw new Error('Expected cross-origin cover redirect to not render.');
    }
    assertRedirectIsolation(fixture);

    fixture.setCrossOriginRedirects(false);
    await waitFor('refresh library for online cover', () =>
      web.evaluate(click('[aria-label="Refresh library"]')),
    );
    await waitFor('rendered online covers', () => web.evaluate(allRenderedCovers));
    if (fixture.sameOriginCoverRedirects < 2) {
      throw new Error('Expected followed same-origin cover redirects.');
    }
    if (fixture.covers !== 2) {
      throw new Error(`Expected two cached cover transfers, received ${fixture.covers}.`);
    }

    fixture.setGateDownloads(true);
    await waitFor('start gated open download', () => web.evaluate(click('[data-book-open]')));
    await waitFor(
      'gated open download cancel controls',
      async () =>
        fixture.gatedDownloads === 1 &&
        (await web.evaluate(
          "Boolean(document.querySelector('[data-download-cancel]') && document.querySelector('[data-banner=\"active-download\"] button'))",
        )),
    );
    await waitFor('open settings during gated download', () =>
      web.evaluate(click('[aria-label="Open settings"]')),
    );
    await waitFor('settings dialog visible during gated download', () =>
      web.evaluate("Boolean(document.querySelector('#library-settings-title'))"),
    );
    await adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    await waitFor('Android Back closes settings before cancelling open download', () =>
      web.evaluate(
        "Boolean(!document.querySelector('#library-settings-title') && document.querySelector('[data-download-cancel]'))",
      ),
    );
    if (fixture.cancelledDownloads !== 0) {
      throw new Error('Expected Android Back to close Settings without cancelling EPUB transfer.');
    }

    await waitFor('open More filters during gated download', () =>
      web.evaluate(click('[aria-controls="library-filter-panel"]')),
    );
    await waitFor('open author combobox during gated download', () =>
      web.evaluate(`(() => {
        const input = document.querySelector('#library-author-filter');
        if (!input) return false;
        input.click();
        return document.querySelector('#library-author-filter-listbox')?.hidden === false;
      })()`),
    );
    await adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    await waitFor('Android Back closes combobox before More filters', () =>
      web.evaluate(
        "Boolean(document.querySelector('#library-author-filter-listbox')?.hidden === true && document.querySelector('#library-filter-panel') && document.querySelector('[data-download-cancel]'))",
      ),
    );
    await adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    await waitFor('Android Back closes More filters before open download', () =>
      web.evaluate(
        "Boolean(!document.querySelector('#library-filter-panel') && document.querySelector('[data-download-cancel]'))",
      ),
    );
    if (fixture.cancelledDownloads !== 0) {
      throw new Error('Expected Android Back to close filters without cancelling EPUB transfer.');
    }

    await waitFor('cancel open download from card button', () =>
      web.evaluate(click('[data-download-cancel]')),
    );
    await waitFor(
      'open download cancelled via button',
      async () =>
        fixture.cancelledDownloads === 1 &&
        (await web.evaluate(
          `Boolean(!document.querySelector('[data-download-cancel]') && document.querySelector('[data-banner="status-message"]')?.textContent?.includes(${JSON.stringify(`Download cancelled for ${title}.`)}))`,
        )),
    );

    await waitFor('restart gated open download for Back cancel', () =>
      web.evaluate(click('[data-book-open]')),
    );
    await waitFor(
      'second gated open download active',
      async () =>
        fixture.gatedDownloads === 2 &&
        (await web.evaluate("Boolean(document.querySelector('[data-download-cancel]'))")),
    );
    await adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    await waitFor(
      'Android Back cancels active open download on bare library',
      async () =>
        fixture.cancelledDownloads === 2 &&
        (await web.evaluate("Boolean(!document.querySelector('[data-download-cancel]'))")),
    );
    if (!(await readPid(adb, packageName))) {
      throw new Error('Expected Turnleaf to remain open when Back cancels an active transfer.');
    }

    fixture.setGateDownloads(false);
    await waitFor('catalog book', () => web.evaluate(click('[data-book-open]')));
    await waitFor('downloaded first chapter', () => web.evaluate(settledChapter(1)));
    await waitFor('isolated first chapter markup', () => web.evaluate(chapterIsolated(1)));
    await waitFor('manifest stylesheet and embedded font', () => web.evaluate(styledChapter(1)));
    if (fixture.sameOriginDownloadRedirects !== 1) {
      throw new Error('Expected one followed same-origin EPUB redirect.');
    }
    if (fixture.downloads !== 1) throw new Error('Expected one EPUB transfer.');
    assertNoHostileRequests(fixture, 'opening Chapter 1');

    // Create a bookmark in the reader and verify both readerBookmarks and readerNoteMeta persist in SQLite.
    await waitFor('toggle bookmark in reader', async () => {
      if (await web.evaluate(click('[aria-label="Bookmark this page"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
    await waitFor('persisted bookmark and readerNoteMeta in SQLite', async () => {
      const result = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
        database: 'turnleaf',
        statement: "SELECT key, value FROM preferences WHERE key LIKE 'readerBookmarks:%' OR key LIKE 'readerNoteMeta:%'",
        values: [],
      })`);
      const rows = Array.isArray(result?.values) ? result.values : [];
      const hasBookmarks = rows.some(
        (row) =>
          typeof row.key === 'string' &&
          row.key.startsWith('readerBookmarks:') &&
          row.value !== '[]',
      );
      const hasNoteMeta = rows.some(
        (row) =>
          typeof row.key === 'string' &&
          row.key.startsWith('readerNoteMeta:') &&
          typeof row.value === 'string' &&
          row.value.includes(title),
      );
      return hasBookmarks && hasNoteMeta;
    });

    await waitFor('return to library for offline preemption check', async () => {
      if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });

    // Exercise native SAF export spool + cancel, native SAF import picker + cancel, and backup copy/restore round-trip.
    await waitFor('open settings for backup journey', () =>
      web.evaluate(click('[aria-label="Open settings"]')),
    );
    await waitFor('settings dialog visible for backup journey', () =>
      web.evaluate("Boolean(document.querySelector('#library-settings-notes-backup-title'))"),
    );
    await waitFor('launch native SAF export document picker', () =>
      web.evaluate(`(() => {
        const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
        const btn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Export JSON backup');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`),
    );
    await waitFor('native SAF export picker visible', async () =>
      isExternalPickerFocused(await readFocusedWindow(), packageName),
    );
    await waitFor(
      'return to settings after canceling SAF export without crashing',
      createExternalPickerReturnCheck({
        packageName,
        readPid: () => readPid(adb, packageName),
        readFocusedWindow,
        sendBack: () => adb('shell', 'input', 'keyevent', 'KEYCODE_BACK'),
        isReady: () =>
          web.evaluate(`(() => {
            const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
            const btn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Restore JSON backup');
            return Boolean(btn && !btn.disabled);
          })()`),
      }),
    );
    // Force MainActivity destruction while the SAF import picker is open to verify appRestoredResult recovery.
    previousAlwaysFinishActivities = (
      await adb('shell', 'settings', 'get', 'global', 'always_finish_activities')
    ).trim();
    await adb('shell', 'settings', 'put', 'global', 'always_finish_activities', '1');
    await waitFor('launch native SAF import document picker', () =>
      web.evaluate(`(() => {
        const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
        const btn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Restore JSON backup');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`),
    );
    await waitFor('native SAF import picker visible', async () =>
      isExternalPickerFocused(await readFocusedWindow(), packageName),
    );
    // Allow Android to destroy MainActivity under always_finish_activities=1 before returning from SAF.
    await delay(500);
    await web.close();
    web = null;
    await waitFor(
      'return to recreated MainActivity after canceling SAF import',
      createExternalPickerReturnCheck({
        packageName,
        readPid: () => readPid(adb, packageName),
        readFocusedWindow,
        sendBack: () => adb('shell', 'input', 'keyevent', 'KEYCODE_BACK'),
      }),
    );
    if (!previousAlwaysFinishActivities || previousAlwaysFinishActivities === 'null') {
      await adb('shell', 'settings', 'delete', 'global', 'always_finish_activities');
    } else {
      await adb(
        'shell',
        'settings',
        'put',
        'global',
        'always_finish_activities',
        previousAlwaysFinishActivities,
      );
    }
    previousAlwaysFinishActivities = undefined;
    web = await connectWebView();
    await web.evaluate(installCspMonitor);
    await waitFor('recreated library ready after SAF import cancel', async () => {
      if (fixture.inFlightRequests > 0) return false;
      return web.evaluate(`(() => {
        const openSettings = document.querySelector('[aria-label="Open settings"]');
        const refreshButton = document.querySelector('[aria-label="Refresh library"]');
        return Boolean(
          openSettings &&
            refreshButton &&
            !refreshButton.disabled &&
            !document.querySelector('[data-banner="restored-export-error"]'),
        );
      })()`);
    });
    await waitFor('reopen settings after SAF recreation to verify backup controls unlocked', () =>
      web.evaluate(`(() => {
        if (document.querySelector('#library-settings-notes-backup-title')) return true;
        const openBtn = document.querySelector('[aria-label="Open settings"]');
        if (!openBtn) return false;
        openBtn.click();
        return false;
      })()`),
    );
    await waitFor('backup controls unlocked with no spurious error after SAF recreation', () =>
      web.evaluate(`(() => {
        const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
        const restoreBtn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Restore JSON backup');
        const alert = section?.querySelector('p[role="alert"]')?.textContent?.trim();
        return Boolean(restoreBtn && !restoreBtn.disabled && !alert);
      })()`),
    );
    await web.evaluate(`(() => {
      window.__turnleafCapturedBackupJson = null;
      window.__turnleafOrigClipboardWriteText = navigator.clipboard?.writeText?.bind(navigator.clipboard) ?? null;
      if (navigator.clipboard) {
        navigator.clipboard.writeText = async (text) => {
          window.__turnleafCapturedBackupJson = String(text ?? '');
        };
      }
      return true;
    })()`);
    await waitFor('copy real v5 JSON backup before offline restore check', () =>
      web.evaluate(`(() => {
        const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
        const btn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Copy JSON backup');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`),
    );
    const capturedBackupJson = await waitFor(
      'captured v5 backup JSON from Copy JSON backup',
      async () => {
        const value = await web.evaluate('window.__turnleafCapturedBackupJson');
        return typeof value === 'string' && value.length > 0 ? value : false;
      },
    );
    await web.evaluate(`(() => {
      if (navigator.clipboard && window.__turnleafOrigClipboardWriteText) {
        navigator.clipboard.writeText = window.__turnleafOrigClipboardWriteText;
      }
      delete window.__turnleafOrigClipboardWriteText;
      delete window.__turnleafCapturedBackupJson;
      return true;
    })()`);
    const capturedBackup = JSON.parse(capturedBackupJson);
    const primaryBackupBook = Array.isArray(capturedBackup?.books)
      ? capturedBackup.books.find((entry) => entry?.title === title)
      : null;
    // No page has been turned yet, so the backup holds the bookmark but no readingState; one is
    // added below from the Chapter 1 bookmark.
    if (capturedBackup?.version !== EXPECTED_BACKUP_VERSION || !primaryBackupBook?.bookId) {
      throw new Error(
        `Expected v${EXPECTED_BACKUP_VERSION} backup JSON containing "${title}", received version=${capturedBackup?.version}.`,
      );
    }
    await waitFor('close settings before offline backup restore check', () =>
      web.evaluate(click('button[aria-label="Close settings"]')),
    );
    await waitFor('settings closed before offline backup restore check', () =>
      web.evaluate("!document.querySelector('#library-settings-title')"),
    );

    // Go offline, queue a real offline page turn in sync_queue, restore a newer v5 backup over it,
    // and verify reconnect sync sends zero stale uploads and preserves the restored position.
    disabledNetwork = true;
    await adb('shell', 'svc', 'data', 'disable');
    await adb('shell', 'svc', 'wifi', 'disable');
    await waitForDisconnectedState(
      'disconnected state before offline backup restore check',
      web,
      fixture,
    );
    fixture.setOffline(true);
    const uploadsBeforeBackupRestore = fixture.uploads.length;

    await waitFor('open downloaded book offline for backup restore check', () =>
      web.evaluate(
        click(`[aria-label^="Open ${title}, ${seriesTitle}, downloaded for offline reading"]`),
      ),
    );
    await waitFor('settled Chapter 1 before offline turn for backup restore check', () =>
      web.evaluate(settledChapter(1)),
    );
    await turnUntilChapter(web, 2);
    await waitFor('settled Chapter 2 offline turn before backup restore check', () =>
      web.evaluate(settledChapter(2)),
    );
    const queuedOfflineRow = await waitFor(
      'queued offline progress row in SQLite before backup restore',
      async () => {
        const result = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT sq.book_id, sq.updated_at, sq.revision, rs.local_updated_at FROM sync_queue sq INNER JOIN reading_state rs ON rs.book_id = sq.book_id WHERE sq.book_id = ? AND rs.pending_sync = 1',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`);
        const row = Array.isArray(result?.values) ? result.values[0] : null;
        return row?.local_updated_at ? row : false;
      },
    );
    await waitFor('return to library for offline backup restore', async () => {
      if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
    await waitFor('open settings for offline backup restore', () =>
      web.evaluate(click('[aria-label="Open settings"]')),
    );
    await waitFor('settings dialog visible for offline backup restore', () =>
      web.evaluate("Boolean(document.querySelector('#library-settings-notes-backup-title'))"),
    );
    await waitFor('expand Paste JSON backup panel', () =>
      web.evaluate(`(() => {
        const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
        const btn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Paste JSON backup');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`),
    );
    const newerBackupTimestamp = new Date(
      Date.parse(String(queuedOfflineRow.local_updated_at)) + 1_000,
    ).toISOString();
    // Restore the Chapter 1 bookmark location as the newer reading position.
    const chapterOneBookmark = primaryBackupBook.bookmarks?.[0];
    if (!chapterOneBookmark?.cfi) {
      throw new Error(`Expected a Chapter 1 bookmark in the backup for "${title}".`);
    }
    primaryBackupBook.readingState = {
      cfi: chapterOneBookmark.cfi,
      xpath: null,
      percentage: Number(chapterOneBookmark.percentage) || 0,
      ...(chapterOneBookmark.chapter ? { chapterLabel: chapterOneBookmark.chapter } : {}),
      localUpdatedAt: newerBackupTimestamp,
    };
    const newerBackupJson = JSON.stringify(capturedBackup);
    await waitFor('populate paste backup textarea and submit restore', () =>
      web.evaluate(`(() => {
        const textarea = document.querySelector('#settings-notes-paste-input');
        if (!textarea) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        if (!setter) return false;
        setter.call(textarea, ${JSON.stringify(newerBackupJson)});
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
        const btn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Restore pasted JSON');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`),
    );
    await waitFor('backup restore summary card visible and SQLite sync_queue cleared', async () => {
      const hasSummary = await web.evaluate(
        'Boolean(document.querySelector(\'[data-purpose="restore-summary-card"]\'))',
      );
      if (!hasSummary) return false;
      const [queueRes, stateRes] = await Promise.all([
        web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT book_id FROM sync_queue WHERE book_id = ?',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`),
        web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT cfi, local_updated_at, pending_sync FROM reading_state WHERE book_id = ?',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`),
      ]);
      const queueRows = Array.isArray(queueRes?.values) ? queueRes.values : [];
      const stateRow = Array.isArray(stateRes?.values) ? stateRes.values[0] : null;
      return (
        queueRows.length === 0 &&
        Number(stateRow?.pending_sync) === 0 &&
        stateRow?.local_updated_at === newerBackupTimestamp &&
        stateRow?.cfi === primaryBackupBook.readingState.cfi
      );
    });
    await waitFor('close settings after backup journey', () =>
      web.evaluate(click('button[aria-label="Close settings"]')),
    );
    await waitFor('settings closed after backup journey', () =>
      web.evaluate("!document.querySelector('#library-settings-title')"),
    );

    // Reconnect and verify sync flushes zero stale uploads and preserves the restored local position.
    fixture.setOffline(false);
    await adb('shell', 'svc', 'wifi', 'enable');
    await adb('shell', 'svc', 'data', 'enable');
    disabledNetwork = false;
    await waitFor('reconnected state after backup restore', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connected === true && fixture.inFlightRequests === 0;
    });
    await waitFor('trigger library refresh after backup restore reconnect', () =>
      web.evaluate(click('[aria-label="Refresh library"]')),
    );
    await waitFor('library refresh settled after backup restore reconnect', async () => {
      if (fixture.inFlightRequests > 0) return false;
      return web.evaluate(`(() => {
        const button = document.querySelector('[aria-label="Refresh library"]');
        return Boolean(button && !button.disabled);
      })()`);
    });
    if (fixture.uploads.length !== uploadsBeforeBackupRestore) {
      throw new Error(
        `Expected zero stale progress uploads after restoring a newer v5 backup over queued offline progress, got ${fixture.uploads.length - uploadsBeforeBackupRestore}.`,
      );
    }
    const postReconnectStateRes = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
      database: 'turnleaf',
      statement: 'SELECT cfi, local_updated_at, pending_sync FROM reading_state WHERE book_id = ?',
      values: [${JSON.stringify(primaryBackupBook.bookId)}],
    })`);
    const postReconnectState = Array.isArray(postReconnectStateRes?.values)
      ? postReconnectStateRes.values[0]
      : null;
    if (
      Number(postReconnectState?.pending_sync) !== 0 ||
      postReconnectState?.local_updated_at !== newerBackupTimestamp ||
      postReconnectState?.cfi !== primaryBackupBook.readingState.cfi
    ) {
      throw new Error(
        `Expected restored reading_state to stay intact after reconnect, received ${JSON.stringify(postReconnectState)}.`,
      );
    }

    // Exercise a real restored SAF backup over queued offline progress while MainActivity is
    // destroyed under always_finish_activities=1 and recreated online.
    disabledNetwork = true;
    await adb('shell', 'svc', 'data', 'disable');
    await adb('shell', 'svc', 'wifi', 'disable');
    let prevSafOfflineReqCount = -1;
    await waitFor('disconnected state before SAF backup restore check', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      if (
        status?.connected !== false ||
        status?.connectionType !== 'none' ||
        fixture.inFlightRequests > 0
      ) {
        prevSafOfflineReqCount = -1;
        return false;
      }
      const currentReqCount = fixture.requestCount;
      const settled = currentReqCount === prevSafOfflineReqCount;
      prevSafOfflineReqCount = currentReqCount;
      return settled;
    });
    fixture.setOffline(true);
    const uploadsBeforeSafRestore = fixture.uploads.length;

    await waitFor('open downloaded book offline for SAF restore check', () =>
      web.evaluate(
        click(`[aria-label^="Open ${title}, ${seriesTitle}, downloaded for offline reading"]`),
      ),
    );
    await waitFor('settled Chapter 1 before offline turn for SAF restore check', () =>
      web.evaluate(settledChapter(1)),
    );
    await turnUntilChapter(web, 2);
    await waitFor('settled Chapter 2 offline turn before SAF restore check', () =>
      web.evaluate(settledChapter(2)),
    );
    const queuedSafOfflineRow = await waitFor(
      'queued offline progress row in SQLite before SAF backup restore',
      async () => {
        const result = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT sq.book_id, sq.updated_at, sq.revision, rs.local_updated_at FROM sync_queue sq INNER JOIN reading_state rs ON rs.book_id = sq.book_id WHERE sq.book_id = ? AND rs.pending_sync = 1',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`);
        const row = Array.isArray(result?.values) ? result.values[0] : null;
        return row?.local_updated_at ? row : false;
      },
    );
    await waitFor('return to library for SAF backup restore', async () => {
      if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
    await waitFor('open settings for SAF backup restore', () =>
      web.evaluate(click('[aria-label="Open settings"]')),
    );
    await waitFor('settings dialog visible for SAF backup restore', () =>
      web.evaluate("Boolean(document.querySelector('#library-settings-notes-backup-title'))"),
    );
    const safBackupTimestamp = new Date(
      Date.parse(String(queuedSafOfflineRow.local_updated_at)) + 1_000,
    ).toISOString();
    primaryBackupBook.readingState = {
      cfi: chapterOneBookmark.cfi,
      xpath: null,
      percentage: Number(chapterOneBookmark.percentage) || 0,
      ...(chapterOneBookmark.chapter ? { chapterLabel: chapterOneBookmark.chapter } : {}),
      localUpdatedAt: safBackupTimestamp,
    };
    const safBackupFileName = 'turnleaf-saf-restore.json';
    pushedSafBackupLocalDir = mkdtempSync(join(tmpdir(), 'turnleaf-saf-backup-'));
    const safBackupLocalPath = join(pushedSafBackupLocalDir, safBackupFileName);
    writeFileSync(safBackupLocalPath, JSON.stringify(capturedBackup), 'utf8');
    pushedSafBackupDevicePath = `/sdcard/Download/${safBackupFileName}`;
    await adb('push', safBackupLocalPath, pushedSafBackupDevicePath);
    await adb(
      'shell',
      'am',
      'broadcast',
      '-a',
      'android.intent.action.MEDIA_SCANNER_SCAN_FILE',
      '-d',
      `file://${pushedSafBackupDevicePath}`,
    );

    previousAlwaysFinishActivities = (
      await adb('shell', 'settings', 'get', 'global', 'always_finish_activities')
    ).trim();
    await adb('shell', 'settings', 'put', 'global', 'always_finish_activities', '1');
    await waitFor('launch native SAF import picker for real backup restore', () =>
      web.evaluate(`(() => {
        const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
        const btn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Restore JSON backup');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`),
    );
    await waitFor('native SAF import picker visible for real backup restore', async () =>
      isExternalPickerFocused(await readFocusedWindow(), packageName),
    );
    await delay(500);
    await web.close();
    web = null;

    // Re-enable network while MainActivity is destroyed so recreated startup runs online and must
    // finish the restored SAF backup before starting progress sync.
    fixture.setOffline(false);
    await adb('shell', 'svc', 'wifi', 'enable');
    await adb('shell', 'svc', 'data', 'enable');
    disabledNetwork = false;

    await waitFor('select pushed SAF backup JSON in native document picker', async () => {
      const focus = await readFocusedWindow();
      if (!isExternalPickerFocused(focus, packageName)) {
        return focus.includes(packageName);
      }
      await adb('shell', 'uiautomator', 'dump', '/sdcard/window_dump.xml');
      const xml = await adb('shell', 'cat', '/sdcard/window_dump.xml');
      const target = findUiNodeCenterByText(xml, safBackupFileName);
      if (target) {
        await adb('shell', 'input', 'tap', String(target.x), String(target.y));
        await delay(500);
        return false;
      }
      const downloadsTab =
        findUiNodeCenterByText(xml, 'Downloads') ?? findUiNodeCenterByText(xml, 'Show roots');
      if (downloadsTab) {
        await adb('shell', 'input', 'tap', String(downloadsTab.x), String(downloadsTab.y));
      }
      await delay(500);
      return false;
    });
    if (!previousAlwaysFinishActivities || previousAlwaysFinishActivities === 'null') {
      await adb('shell', 'settings', 'delete', 'global', 'always_finish_activities');
    } else {
      await adb(
        'shell',
        'settings',
        'put',
        'global',
        'always_finish_activities',
        previousAlwaysFinishActivities,
      );
    }
    previousAlwaysFinishActivities = undefined;
    web = await connectWebView();
    await web.evaluate(installCspMonitor);
    await waitFor('SAF restored backup applied and SQLite sync_queue cleared', async () => {
      const hasSummary = await web.evaluate(
        'Boolean(document.querySelector(\'[data-purpose="restore-summary-card"]\'))',
      );
      if (!hasSummary) return false;
      const [queueRes, stateRes] = await Promise.all([
        web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT book_id FROM sync_queue WHERE book_id = ?',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`),
        web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT cfi, local_updated_at, pending_sync FROM reading_state WHERE book_id = ?',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`),
      ]);
      const queueRows = Array.isArray(queueRes?.values) ? queueRes.values : [];
      const stateRow = Array.isArray(stateRes?.values) ? stateRes.values[0] : null;
      return (
        queueRows.length === 0 &&
        Number(stateRow?.pending_sync) === 0 &&
        stateRow?.local_updated_at === safBackupTimestamp &&
        stateRow?.cfi === primaryBackupBook.readingState.cfi
      );
    });
    await waitFor('online startup settled after SAF backup restore', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connected === true && fixture.inFlightRequests === 0;
    });
    if (fixture.uploads.length !== uploadsBeforeSafRestore) {
      throw new Error(
        `Expected zero stale progress uploads after SAF backup restore under always_finish_activities=1, got ${fixture.uploads.length - uploadsBeforeSafRestore}.`,
      );
    }
    await waitFor('close settings after SAF backup restore', () =>
      web.evaluate(click('button[aria-label="Close settings"]')),
    );
    await waitFor('settings closed after SAF backup restore', () =>
      web.evaluate("!document.querySelector('#library-settings-title')"),
    );

    // Trigger a real held sync conflict banner, restore a newer backup over it, and verify the
    // conflict banner clears immediately without manual refresh or stale uploads.
    disabledNetwork = true;
    await adb('shell', 'svc', 'data', 'disable');
    await adb('shell', 'svc', 'wifi', 'disable');
    let prevConflictOfflineReqCount = -1;
    await waitFor('disconnected state before held-conflict backup restore check', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      if (
        status?.connected !== false ||
        status?.connectionType !== 'none' ||
        fixture.inFlightRequests > 0
      ) {
        prevConflictOfflineReqCount = -1;
        return false;
      }
      const currentReqCount = fixture.requestCount;
      const settled = currentReqCount === prevConflictOfflineReqCount;
      prevConflictOfflineReqCount = currentReqCount;
      return settled;
    });
    fixture.setOffline(true);
    await waitFor('open downloaded book offline for held-conflict check', () =>
      web.evaluate(
        click(`[aria-label^="Open ${title}, ${seriesTitle}, downloaded for offline reading"]`),
      ),
    );
    await waitFor('settled Chapter 1 before offline turn for held-conflict check', () =>
      web.evaluate(settledChapter(1)),
    );
    await turnUntilChapter(web, 2);
    await waitFor('settled Chapter 2 offline turn for held-conflict check', () =>
      web.evaluate(settledChapter(2)),
    );
    const queuedConflictRow = await waitFor(
      'queued offline progress row in SQLite for held-conflict check',
      async () => {
        const result = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT sq.book_id, rs.local_updated_at FROM sync_queue sq INNER JOIN reading_state rs ON rs.book_id = sq.book_id WHERE sq.book_id = ? AND rs.pending_sync = 1',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`);
        const row = Array.isArray(result?.values) ? result.values[0] : null;
        return row?.local_updated_at ? row : false;
      },
    );
    await waitFor('return to library for held-conflict check', async () => {
      if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
    const conflictRemoteTimestamp = new Date(
      Math.max(Date.now(), Date.parse(String(queuedConflictRow.local_updated_at))) + 60_000,
    ).toISOString();
    fixture.setNextProgressUploadStatus(503);
    fixture.setRemoteProgressOverride(1, {
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 1,
      bookScrollId: '//body/p[99]',
      lastModifiedUtc: conflictRemoteTimestamp,
    });
    fixture.setOffline(false);
    await adb('shell', 'svc', 'wifi', 'enable');
    await adb('shell', 'svc', 'data', 'enable');
    disabledNetwork = false;
    await waitFor('reconnected state for held-conflict check', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connected === true && fixture.inFlightRequests === 0;
    });
    await waitFor('held sync conflict banner visible in library', async () => {
      const hasBanner = await web.evaluate(
        "Boolean(document.querySelector('[data-sync-conflict-banner]'))",
      );
      if (hasBanner) {
        const res = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT conflict_hold, conflict_remote_json FROM sync_queue WHERE book_id = ?',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`);
        const row = Array.isArray(res?.values) ? res.values[0] : null;
        if (Number(row?.conflict_hold) === 1 && typeof row?.conflict_remote_json === 'string') {
          const parsedRemote = JSON.parse(row.conflict_remote_json);
          if (
            parsedRemote?.bookScrollId === '//body/p[99]' &&
            parsedRemote?.lastModifiedUtc === conflictRemoteTimestamp
          ) {
            return true;
          }
        }
      }
      await web.evaluate(`(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Retry sync');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      return false;
    });
    const uploadsBeforeConflictRestore = fixture.uploads.length;
    await waitFor('open settings to restore backup over held conflict', () =>
      web.evaluate(click('[aria-label="Open settings"]')),
    );
    await waitFor('expand Paste JSON backup panel over held conflict', () =>
      web.evaluate(`(() => {
        const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
        const btn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Paste JSON backup');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`),
    );
    const conflictRestoreTimestamp = new Date(
      Date.parse(String(queuedConflictRow.local_updated_at)) + 2_000,
    ).toISOString();
    primaryBackupBook.readingState = {
      cfi: chapterOneBookmark.cfi,
      xpath: null,
      percentage: Number(chapterOneBookmark.percentage) || 0,
      ...(chapterOneBookmark.chapter ? { chapterLabel: chapterOneBookmark.chapter } : {}),
      localUpdatedAt: conflictRestoreTimestamp,
    };
    const conflictRestoreJson = JSON.stringify(capturedBackup);
    await waitFor('submit pasted backup restore over held conflict', () =>
      web.evaluate(`(() => {
        const textarea = document.querySelector('#settings-notes-paste-input');
        if (!textarea) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        if (!setter) return false;
        setter.call(textarea, ${JSON.stringify(conflictRestoreJson)});
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
        const btn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Restore pasted JSON');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`),
    );
    await waitFor('backup restore over held conflict completed in SQLite', async () => {
      const hasSummary = await web.evaluate(
        'Boolean(document.querySelector(\'[data-purpose="restore-summary-card"]\'))',
      );
      if (!hasSummary) return false;
      const [queueRes, stateRes] = await Promise.all([
        web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT book_id FROM sync_queue WHERE book_id = ?',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`),
        web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT cfi, local_updated_at, pending_sync FROM reading_state WHERE book_id = ?',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`),
      ]);
      const queueRows = Array.isArray(queueRes?.values) ? queueRes.values : [];
      const stateRow = Array.isArray(stateRes?.values) ? stateRes.values[0] : null;
      return (
        queueRows.length === 0 &&
        Number(stateRow?.pending_sync) === 0 &&
        stateRow?.local_updated_at === conflictRestoreTimestamp &&
        stateRow?.cfi === primaryBackupBook.readingState.cfi
      );
    });
    await waitFor('close settings after held-conflict backup restore', () =>
      web.evaluate(click('button[aria-label="Close settings"]')),
    );
    await waitFor('held conflict banner cleared immediately without manual refresh', () =>
      web.evaluate(
        "!document.querySelector('#library-settings-title') && !document.querySelector('[data-sync-conflict-banner]')",
      ),
    );
    if (fixture.uploads.length !== uploadsBeforeConflictRestore) {
      throw new Error(
        `Expected zero stale progress uploads after restoring backup over held conflict, got ${fixture.uploads.length - uploadsBeforeConflictRestore}.`,
      );
    }

    // Verify sync resumes after the backup restore and a subsequent divergent remote update
    // produces a fresh held conflict banner without reusing stale pre-restore conflict data.
    disabledNetwork = true;
    await adb('shell', 'svc', 'data', 'disable');
    await adb('shell', 'svc', 'wifi', 'disable');
    let prevPostRestoreOfflineReqCount = -1;
    await waitFor('disconnected state before post-restore held-conflict check', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      if (
        status?.connected !== false ||
        status?.connectionType !== 'none' ||
        fixture.inFlightRequests > 0
      ) {
        prevPostRestoreOfflineReqCount = -1;
        return false;
      }
      const currentReqCount = fixture.requestCount;
      const settled = currentReqCount === prevPostRestoreOfflineReqCount;
      prevPostRestoreOfflineReqCount = currentReqCount;
      return settled;
    });
    fixture.setOffline(true);
    await waitFor('open downloaded book offline after restore for subsequent conflict check', () =>
      web.evaluate(
        click(`[aria-label^="Open ${title}, ${seriesTitle}, downloaded for offline reading"]`),
      ),
    );
    await waitFor('settled Chapter 1 before post-restore offline turn', () =>
      web.evaluate(settledChapter(1)),
    );
    await turnUntilChapter(web, 2);
    await waitFor('settled Chapter 2 offline turn after restore', () =>
      web.evaluate(settledChapter(2)),
    );
    const postRestoreQueuedRow = await waitFor(
      'queued offline progress row in SQLite after restore',
      async () => {
        const result = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT sq.book_id, rs.local_updated_at FROM sync_queue sq INNER JOIN reading_state rs ON rs.book_id = sq.book_id WHERE sq.book_id = ? AND rs.pending_sync = 1',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`);
        const row = Array.isArray(result?.values) ? result.values[0] : null;
        return row?.local_updated_at ? row : false;
      },
    );
    await waitFor('return to library for post-restore held-conflict check', async () => {
      if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
    const postRestoreConflictRemoteTimestamp = new Date(
      Math.max(
        Date.now(),
        Date.parse(String(postRestoreQueuedRow.local_updated_at)),
        Date.parse(conflictRemoteTimestamp),
      ) + 60_000,
    ).toISOString();
    fixture.setNextProgressUploadStatus(503);
    fixture.setRemoteProgressOverride(1, {
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 1,
      bookScrollId: '//body/p[100]',
      lastModifiedUtc: postRestoreConflictRemoteTimestamp,
    });
    fixture.setOffline(false);
    await adb('shell', 'svc', 'wifi', 'enable');
    await adb('shell', 'svc', 'data', 'enable');
    disabledNetwork = false;
    await waitFor('reconnected state for post-restore held-conflict check', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connected === true && fixture.inFlightRequests === 0;
    });
    await waitFor('fresh post-restore held sync conflict banner visible in library', async () => {
      const hasBanner = await web.evaluate(
        "Boolean(document.querySelector('[data-sync-conflict-banner]'))",
      );
      if (hasBanner) {
        const res = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT conflict_hold, conflict_remote_json FROM sync_queue WHERE book_id = ?',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`);
        const row = Array.isArray(res?.values) ? res.values[0] : null;
        if (Number(row?.conflict_hold) === 1 && typeof row?.conflict_remote_json === 'string') {
          const parsedRemote = JSON.parse(row.conflict_remote_json);
          if (
            parsedRemote?.bookScrollId === '//body/p[100]' &&
            parsedRemote?.lastModifiedUtc === postRestoreConflictRemoteTimestamp
          ) {
            return true;
          }
          throw new Error(
            `Expected fresh post-restore conflict remote payload (//body/p[100]), got ${row.conflict_remote_json}`,
          );
        }
      }
      await web.evaluate(`(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Retry sync');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      return false;
    });

    // Clear the post-restore conflict back to Chapter 1 before continuing to the secondary book.
    fixture.setRemoteProgressOverride(1, null);
    await waitFor('open settings to clear post-restore held conflict', () =>
      web.evaluate(click('[aria-label="Open settings"]')),
    );
    await waitFor('expand Paste JSON backup panel to clear post-restore conflict', () =>
      web.evaluate(`(() => {
        const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
        const btn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Paste JSON backup');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`),
    );
    const cleanupRestoreTimestamp = new Date(
      Math.max(
        Date.now(),
        Date.parse(String(postRestoreQueuedRow.local_updated_at)),
        Date.parse(conflictRestoreTimestamp),
      ) + 2_000,
    ).toISOString();
    primaryBackupBook.readingState = {
      cfi: chapterOneBookmark.cfi,
      xpath: null,
      percentage: Number(chapterOneBookmark.percentage) || 0,
      ...(chapterOneBookmark.chapter ? { chapterLabel: chapterOneBookmark.chapter } : {}),
      localUpdatedAt: cleanupRestoreTimestamp,
    };
    const cleanupRestoreJson = JSON.stringify(capturedBackup);
    await waitFor('submit pasted backup restore to clear post-restore conflict', () =>
      web.evaluate(`(() => {
        const textarea = document.querySelector('#settings-notes-paste-input');
        if (!textarea) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        if (!setter) return false;
        setter.call(textarea, ${JSON.stringify(cleanupRestoreJson)});
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        const section = document.querySelector('[aria-labelledby="library-settings-notes-backup-title"]');
        const btn = [...(section?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Restore pasted JSON');
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`),
    );
    await waitFor('post-restore conflict cleared in SQLite', async () => {
      const hasSummary = await web.evaluate(
        'Boolean(document.querySelector(\'[data-purpose="restore-summary-card"]\'))',
      );
      if (!hasSummary) return false;
      const [queueRes, stateRes] = await Promise.all([
        web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT book_id FROM sync_queue WHERE book_id = ?',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`),
        web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT cfi, local_updated_at, pending_sync FROM reading_state WHERE book_id = ?',
          values: [${JSON.stringify(primaryBackupBook.bookId)}],
        })`),
      ]);
      const queueRows = Array.isArray(queueRes?.values) ? queueRes.values : [];
      const stateRow = Array.isArray(stateRes?.values) ? stateRes.values[0] : null;
      return (
        queueRows.length === 0 &&
        Number(stateRow?.pending_sync) === 0 &&
        stateRow?.local_updated_at === cleanupRestoreTimestamp &&
        stateRow?.cfi === primaryBackupBook.readingState.cfi
      );
    });
    await waitFor('close settings after clearing post-restore conflict', () =>
      web.evaluate(click('button[aria-label="Close settings"]')),
    );
    await waitFor('post-restore conflict banner cleared', () =>
      web.evaluate(
        "!document.querySelector('#library-settings-title') && !document.querySelector('[data-sync-conflict-banner]')",
      ),
    );
    fixture.setSecondaryBook(true);
    await waitFor('refresh library for secondary book', () =>
      web.evaluate(click('[aria-label="Refresh library"]')),
    );
    await waitFor('secondary catalog book card visible for lazy cover loading', () =>
      web.evaluate(`(() => {
        const secondaryOpen = document.querySelector(${JSON.stringify(`[aria-label^="Open ${secondaryTitle}"]`)});
        if (!secondaryOpen) {
          document.querySelector('#library-results')?.scrollIntoView({ block: 'start' });
          return false;
        }
        secondaryOpen.scrollIntoView({ block: 'center' });
        return true;
      })()`),
    );
    await waitFor(
      'secondary catalog cover loaded and fixture requests settled',
      async () =>
        fixture.inFlightRequests === 0 &&
        (await web.evaluate(`(() => {
          const secondaryOpen = document.querySelector(${JSON.stringify(`[aria-label^="Open ${secondaryTitle}"]`)});
          const secondaryCover = secondaryOpen?.closest('[data-book-id]')?.querySelector('img');
          return Boolean(secondaryCover?.complete && secondaryCover.naturalWidth > 0);
        })()`)),
    );
    fixture.setGateDownloads(true);
    await waitFor('start secondary gated open download', () =>
      web.evaluate(click(`[aria-label^="Open ${secondaryTitle}"]`)),
    );
    await waitFor(
      'secondary gated open download active',
      async () =>
        fixture.gatedDownloads === 3 &&
        (await web.evaluate("Boolean(document.querySelector('[data-download-cancel]'))")),
    );
    await waitFor('open saved offline book during uncommitted open transfer', () =>
      web.evaluate(
        click(`[aria-label^="Open ${title}, ${seriesTitle}, downloaded for offline reading"]`),
      ),
    );
    await waitFor(
      'preempted secondary transfer and mounted Reader for offline book',
      async () => fixture.cancelledDownloads === 3 && (await web.evaluate(settledChapter(1))),
    );
    await waitFor('isolated first chapter after offline preemption', () =>
      web.evaluate(chapterIsolated(1)),
    );
    await waitFor('styled first chapter after offline preemption', () =>
      web.evaluate(styledChapter(1)),
    );
    fixture.setGateDownloads(false);

    disabledNetwork = true;
    await adb('shell', 'svc', 'data', 'disable');
    await adb('shell', 'svc', 'wifi', 'disable');
    await waitForDisconnectedState('disconnected state', web, fixture);
    fixture.setOffline(true);
    const uploadCount = fixture.uploads.length;
    // 1. Follow an internal link excursion offline and Return to Chapter 1 without saving excursion progress.
    await followChapterLinkExcursion(web, 1, '#internal-link', 2);
    await waitFor('isolated second chapter markup', () => web.evaluate(chapterIsolated(2)));
    await waitFor('styled second chapter offline', () => web.evaluate(styledChapter(2)));
    assertNoHostileRequests(fixture, 'following internal link to Chapter 2');
    await returnFromExcursion(web, 1);

    // Commit a baseline page turn and step back to Chapter 1 so subsequent Contents jumps are gated excursions.
    await turnUntilChapter(web, 2);
    await waitFor('settled Chapter 2 page turn', () => web.evaluate(settledChapter(2)));
    await stepBackToChapter(web, 1);

    // 2. Jump explicitly via Contents to Chapter 2 (gated), apply 34px, and turn mid-chapter to auto-commit.
    await jumpViaContents(web, 'Chapter 2');
    await waitFor('gated Contents jump landing in Chapter 2', async () => {
      return (
        (await web.evaluate(settledChapter(2))) && (await web.evaluate(excursionControlsVisible))
      );
    });
    await setReaderFontSize(web, 2, 34);
    // Compare the saved and restored passages with the same immersive viewport.
    await settleImmersiveChapterLayout(web, 2);
    await waitFor('excursion controls preserved after font-size change on jump landing', () =>
      web.evaluate(excursionControlsVisible),
    );
    const firstChapterPosition = await waitFor('visible first position in Chapter 2', async () => {
      const position = await web.evaluate(chapterPosition(2));
      return position?.paragraphIndex > 0 && position.progress !== null && position.progress < 100
        ? position
        : false;
    });
    let positionAfterTurn = firstChapterPosition;
    for (let turn = 1; turn <= 3; turn += 1) {
      const previousPosition = positionAfterTurn;
      await turnUntilMidChapter(web, 2, previousPosition);
      positionAfterTurn = await waitForStableMidChapterPosition(web, 2, previousPosition);
      if (turn < 3 && !(await web.evaluate(excursionControlsVisible))) {
        throw new Error(`Expected the excursion controls to remain after page turn ${turn}.`);
      }
    }
    let savedPosition = await waitForStableMidChapterPosition(web, 2, firstChapterPosition);
    await waitFor('excursion controls cleared after page turns following jump', async () => {
      return !(await web.evaluate(excursionControlsVisible));
    });
    // Use a later passage as the restart anchor. A long paragraph can span two pages
    // that share the same EPUB locator even though the first turn commits the excursion.
    for (
      let turn = 0;
      turn < 3 && savedPosition.paragraphIndex <= firstChapterPosition.paragraphIndex;
      turn += 1
    ) {
      const previousPosition = savedPosition;
      await turnUntilMidChapter(web, 2, previousPosition);
      savedPosition = await waitForStableMidChapterPosition(web, 2, previousPosition);
    }
    if (savedPosition.paragraphIndex <= firstChapterPosition.paragraphIndex) {
      throw new Error(
        'No distinct mid-chapter passage was available for the offline restart check.',
      );
    }
    const readRestartAnchor = async () => {
      const response = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
        database: 'turnleaf',
        statement: 'SELECT cfi, kavita_xpath, percentage, sync_revision FROM reading_state WHERE book_id = ?',
        values: [${JSON.stringify(primaryBackupBook.bookId)}],
      })`);
      return response?.values?.[0] ?? null;
    };
    let savedAnchor = null;
    try {
      await waitFor('SQLite to save the committed offline position', async () => {
        savedAnchor = await readRestartAnchor();
        return Boolean(
          savedAnchor?.cfi && Math.round(savedAnchor.percentage * 100) === savedPosition.progress,
        );
      });
    } catch (cause) {
      throw new Error(
        `SQLite did not save the expected offline progress ${savedPosition.progress}; last row: ${JSON.stringify(savedAnchor)}.`,
        { cause },
      );
    }
    const readRestartLayout = () =>
      web.evaluate(`(() => {
      const viewport = document.querySelector('.epub-container');
      const frame = viewport?.querySelector('iframe');
      const doc = frame?.contentDocument;
      if (!doc?.body) return null;
      const paragraphs = [...doc.querySelectorAll('body > p')];
      const target = paragraphs[Number(${JSON.stringify(savedAnchor?.kavita_xpath?.match(/\/p\[(\d+)\]$/)?.[1] ?? 0)}) - 1];
      const offset = Number(${JSON.stringify(savedAnchor?.cfi?.match(/:(\d+)\)$/)?.[1] ?? 0)});
      const text = target?.firstChild;
      const range = doc.createRange();
      if (text?.nodeType === Node.TEXT_NODE && offset < text.length) {
        range.setStart(text, offset);
        range.setEnd(text, offset + 1);
      }
      const style = frame.contentWindow.getComputedStyle(target ?? doc.body);
      const rectValues = ({ x, y, width, height }) => ({ x, y, width, height });
      return {
        viewport: rectValues(viewport.getBoundingClientRect()),
        frame: rectValues(frame.getBoundingClientRect()),
        scrollLeft: viewport.scrollLeft,
        columnWidth: doc.body.style.columnWidth,
        font: style.font,
        fonts: doc.fonts.status,
        target: rectValues(range.getBoundingClientRect()),
      };
    })()`);
    const savedLayout = await readRestartLayout();
    // 3. Shift columns at 18px, follow an un-turned link excursion to Chapter 1, reflow to 34px, and force-stop.
    await setReaderFontSize(web, 2, 18);
    await followChapterLinkExcursion(web, 2, '#chapter1-link', 1);
    await setReaderFontSize(web, 1, 34);
    await settleImmersiveChapterLayout(web, 1);
    await delay(600);
    await waitFor('active excursion controls on un-turned landing before force-stop', () =>
      web.evaluate(excursionControlsVisible),
    );

    const anchorBeforeRestart = await readRestartAnchor();
    const offlineRequestsBeforeRestart = fixture.offlineRequests.length;
    await web.close();
    web = undefined;
    await adb('shell', 'am', 'force-stop', packageName);
    const restartLaunch = await adb(
      'shell',
      'am',
      'start',
      '-W',
      '-n',
      `${packageName}/app.turnleaf.reader.MainActivity`,
    );
    if (!/^Status: ok\s*$/m.test(restartLaunch) || /^(Error|Exception):/m.test(restartLaunch)) {
      throw new Error(
        `Android failed to relaunch ${packageName}/app.turnleaf.reader.MainActivity: ${redactDiagnostics(restartLaunch).trim()}`,
      );
    }
    web = await connectWebView();
    await web.evaluate(installCspMonitor);
    await waitFor('offline catalog or reopened reader after restart', async () => {
      return (await web.evaluate(renderedCover)) || (await web.evaluate(settledChapter(2)));
    });
    web.assertNoOfflineRequests('offline restart');
    web.clearOutboundRequests();
    await web.evaluate(
      'window.__turnleafOfflineReloadMarker = true; window.location.reload(); true',
    );
    await waitFor('offline reload navigation', () =>
      web.evaluate('window.__turnleafOfflineReloadMarker !== true'),
    );
    await waitFor('offline catalog or reopened reader after reload', async () => {
      if (await web.evaluate(settledChapter(2))) return true;
      if (!(await web.evaluate(renderedCover))) return false;
      return web.evaluate(click('[data-book-open]'));
    });
    await waitFor('offline passage restored after restart', () => web.evaluate(settledChapter(2)));
    await waitFor('isolated offline chapter after restart', () => web.evaluate(chapterIsolated(2)));
    await waitFor('offline styles restored after restart', () => web.evaluate(styledChapter(2)));
    const restoredPosition = await waitForStableChapterPosition(web, 2, savedPosition).catch(
      async (cause) => {
        const anchorAfterRestart = await readRestartAnchor().catch(() => null);
        const layoutAfterRestart = await readRestartLayout().catch(() => null);
        throw new Error(
          `${cause.message} Saved anchor: ${JSON.stringify(savedAnchor)}; before restart: ${JSON.stringify(anchorBeforeRestart)}; after restart: ${JSON.stringify(anchorAfterRestart)}. Saved layout: ${JSON.stringify(savedLayout)}; restored layout: ${JSON.stringify(layoutAfterRestart)}.`,
          { cause },
        );
      },
    );
    await waitFor('stale returnStack cleared after 34px reflow restart', async () => {
      return !(await web.evaluate(excursionControlsVisible));
    });
    web.assertNoOfflineRequests('offline reload');
    assertNoHostileRequests(fixture, 'reopening offline after restart');
    if (fixture.offlineRequests.length > 0) {
      throw new Error(
        `Turnleaf sent authenticated requests offline (${offlineRequestsBeforeRestart} before restart): ${fixture.offlineRequests.join(', ')}.`,
      );
    }

    const captivePortalSettingKeys = [
      'captive_portal_mode',
      'captive_portal_use_https',
      'captive_portal_http_url',
      'captive_portal_https_url',
      'test_url_expiration_time',
      'test_captive_portal_http_url',
      'test_captive_portal_https_url',
    ];
    previousCaptivePortalSettings = await Promise.all(
      captivePortalSettingKeys.map(async (settingKey) => [
        settingKey,
        await adb('shell', 'settings', 'get', 'global', settingKey),
      ]),
    );
    const deviceEpochSeconds = Number.parseInt(await adb('shell', 'date', '+%s'), 10);
    const expirationMs = String(
      (Number.isFinite(deviceEpochSeconds) ? deviceEpochSeconds : Math.floor(Date.now() / 1000)) *
        1000 +
        300_000,
    );
    const portalHttpUrl = `http://localhost:${fixture.port}/connectivity-check`;
    const portalHttpsUrl = `https://localhost:${fixture.port}/connectivity-check`;
    for (const [settingKey, value] of [
      ['captive_portal_mode', '1'],
      ['captive_portal_use_https', '0'],
      ['test_url_expiration_time', expirationMs],
      ['test_captive_portal_http_url', portalHttpUrl],
      ['test_captive_portal_https_url', portalHttpsUrl],
      ['captive_portal_http_url', portalHttpUrl],
      ['captive_portal_https_url', portalHttpsUrl],
    ]) {
      await adb('shell', 'settings', 'put', 'global', settingKey, value);
    }

    fixture.setOffline(false);
    await adb('shell', 'svc', 'wifi', 'enable');
    await waitFor('unvalidated Wi-Fi state', async () => {
      const status = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
      return status?.connectionType === 'wifi' && status?.connected === false;
    });
    const expectedPassagePath = `/body/p[${restoredPosition.paragraphIndex}]`;
    const midChapterUpload = await waitForStablePassageUpload(
      fixture.uploads,
      uploadCount,
      expectedPassagePath,
      restoredPosition.chapter - 1,
    );
    if (midChapterUpload.pageNum !== 1) {
      throw new Error(
        `Expected mid-chapter sync to keep pageNum at 1 of 2, received ${midChapterUpload.pageNum}.`,
      );
    }
    const syncNetworkStatus = await web.evaluate('Capacitor.Plugins.Network.getStatus()');
    if (syncNetworkStatus?.connectionType !== 'wifi' || syncNetworkStatus?.connected !== false) {
      throw new Error(
        `Expected unvalidated Wi-Fi during reconnect sync, got ${JSON.stringify(syncNetworkStatus)}.`,
      );
    }
    // 4. Verify manual Sync Stay here commits a link excursion and manual Sync flushes an explicit jump.
    const uploadsBeforeLinkStaySync = fixture.uploads.length;
    await followChapterLinkExcursion(web, 2, '#chapter1-link', 1);
    await triggerManualReaderSync(web);
    await waitFor('confirm Stay here on divergent manual sync during link excursion', () =>
      web.evaluate(`(() => {
        const stay = Array.from(document.querySelectorAll('[role="alertdialog"] button')).find(
          button => !button.disabled && button.textContent?.trim() === 'Stay here'
        );
        if (!stay) return false;
        stay.click();
        return true;
      })()`),
    );
    await waitFor('link excursion controls cleared after Stay here', async () => {
      return !(await web.evaluate(excursionControlsVisible));
    });
    await waitForStablePassageUpload(fixture.uploads, uploadsBeforeLinkStaySync, '/body/h1[1]', 0);

    const uploadsBeforeJumpSync = fixture.uploads.length;
    await jumpViaContents(web, 'Chapter 2');
    await waitFor('gated Contents jump to Chapter 2 before manual Sync', async () => {
      return (
        (await web.evaluate(settledChapter(2))) && (await web.evaluate(excursionControlsVisible))
      );
    });
    await triggerManualReaderSync(web);
    await waitFor('jump excursion flushed and cleared by manual Sync', async () => {
      return !(await web.evaluate(excursionControlsVisible));
    });
    await waitForStablePassageUpload(fixture.uploads, uploadsBeforeJumpSync, '/body/h1[1]');
    const completionUploadStart = fixture.uploads.length;
    await turnUntilBookEnd(web);
    await waitForStableCompletionUpload(fixture.uploads, completionUploadStart, 2);
    await waitFor('return to library after finishing volume 1', async () => {
      if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
    await waitFor('finished volume 1 hidden and volume 2 selected for continuation', () =>
      web.evaluate(continueReadingNextVolume(volumeTwoTitle, title)),
    );
    await waitFor('rendered cover after reconnect', () => web.evaluate(renderedCover));

    // Reconnect syncAndRefresh runs progress upload and catalog refresh concurrently, so reload once
    // after /api/Reader/progress settles to let automatic startup delta refresh observe pagesRead=2.
    const listBeforeProgressedDelta = fixture.seriesListRequests;
    await web.evaluate('window.__turnleafDeltaReloadMarker = true; window.location.reload(); true');
    await waitFor('online delta reload navigation', () =>
      web.evaluate('window.__turnleafDeltaReloadMarker !== true'),
    );
    await waitFor(
      'series list fetch on progressed delta reload',
      () => fixture.seriesListRequests > listBeforeProgressedDelta,
    );
    await waitFor('updated series_fingerprints row after automatic delta refresh', async () => {
      const fingerprints = await readSqliteSeriesFingerprints(web);
      return (
        fingerprints.length === 2 &&
        Number(fingerprints[0]?.series_id) === 1 &&
        Number(fingerprints[0]?.pages_read) === 2 &&
        Number(fingerprints[1]?.series_id) === 2 &&
        Number(fingerprints[1]?.pages_read) === 0
      );
    });
    await waitFor('settled library toolbar after progressed delta reload', async () => {
      if (fixture.inFlightRequests > 0) return false;
      return web.evaluate(`(() => {
        const button = document.querySelector('[aria-label="Refresh library"]');
        return Boolean(button && !button.disabled);
      })()`);
    });

    // Mutate chapters in /api/Series/series-detail without changing SeriesDto summary fields on /api/Series/v2:
    // verify automatic delta refresh skips series-detail, then verify manual "Refresh library" bypasses
    // series_fingerprints to add, edit, and evict chapters.
    fixture.setExtraChapter(true);
    const listBeforeUnchangedDelta = fixture.seriesListRequests;
    const detailBeforeUnchangedDelta = fixture.seriesDetailRequests;
    await web.evaluate(
      'window.__turnleafUnchangedDeltaReloadMarker = true; window.location.reload(); true',
    );
    await waitFor('unchanged delta reload navigation', () =>
      web.evaluate('window.__turnleafUnchangedDeltaReloadMarker !== true'),
    );
    await waitFor(
      'series list fetch on unchanged delta reload',
      () => fixture.seriesListRequests > listBeforeUnchangedDelta,
    );
    await waitFor('settled library toolbar after unchanged delta reload', async () => {
      if (fixture.inFlightRequests > 0) return false;
      return web.evaluate(`(() => {
        const button = document.querySelector('[aria-label="Refresh library"]');
        return Boolean(button && !button.disabled);
      })()`);
    });
    if (fixture.seriesDetailRequests !== detailBeforeUnchangedDelta) {
      throw new Error(
        `Expected automatic delta refresh to skip series-detail when SeriesDto is unchanged (before=${detailBeforeUnchangedDelta}, after=${fixture.seriesDetailRequests}).`,
      );
    }

    const detailBeforeAddRefresh = fixture.seriesDetailRequests;
    await waitFor('manual refresh for added chapter', () =>
      web.evaluate(click('[aria-label="Refresh library"]')),
    );
    await waitFor(
      'series-detail fetch on manual refresh',
      () => fixture.seriesDetailRequests > detailBeforeAddRefresh,
    );
    await waitFor('added chapter card after manual refresh', () =>
      web.evaluate(`Boolean(document.querySelector('[aria-label^="Open Field Notes Appendix"]'))`),
    );

    const revisedTitle = `${title} (Revised)`;
    fixture.setExtraChapter(false);
    fixture.setChapterTitle(revisedTitle);
    const detailBeforeDeleteRefresh = fixture.seriesDetailRequests;
    await waitFor('manual refresh after chapter deletion and title edit', () =>
      web.evaluate(click('[aria-label="Refresh library"]')),
    );
    await waitFor(
      'series-detail fetch for chapter deletion and title edit',
      () => fixture.seriesDetailRequests > detailBeforeDeleteRefresh,
    );
    await waitFor(
      'deleted unretained chapter evicted and downloaded chapter title updated',
      async () => {
        const [hasExtraChapterCard, books] = await Promise.all([
          web.evaluate(
            `Boolean(document.querySelector('[aria-label^="Open Field Notes Appendix"]'))`,
          ),
          web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT series_id, chapter_id, title, pages_read, download_path, download_status, remote_available FROM books WHERE series_id = 1 ORDER BY chapter_id',
          values: [],
        })`),
        ]);
        const rows = Array.isArray(books?.values) ? books.values : [];
        // A renamed catalog chapter gets a new remote row; its old EPUB remains on an offline row.
        const revisedRemoteChapter = rows.some(
          (book) =>
            Number(book.chapter_id) === 1 &&
            book.title === revisedTitle &&
            Number(book.pages_read) === 2 &&
            Number(book.remote_available) === 1,
        );
        const preservedOfflineDownload = rows.some(
          (book) =>
            Number(book.chapter_id) === 1 &&
            book.title === title &&
            Boolean(book.download_path) &&
            book.download_status === 'available' &&
            Number(book.remote_available) === 0,
        );
        return (
          !hasExtraChapterCard &&
          !rows.some((book) => Number(book.chapter_id) === 3) &&
          revisedRemoteChapter &&
          preservedOfflineDownload
        );
      },
    );
    const finalFingerprints = await readSqliteSeriesFingerprints(web);
    if (
      finalFingerprints.length !== 2 ||
      Number(finalFingerprints[0]?.series_id) !== 1 ||
      Number(finalFingerprints[0]?.pages_read) !== 2 ||
      Number(finalFingerprints[1]?.series_id) !== 2 ||
      Number(finalFingerprints[1]?.pages_read) !== 0
    ) {
      throw new Error(
        `Expected persisted series_fingerprints rows for series 1 (pages_read=2) and series 2 (pages_read=0) after manual refresh, received ${JSON.stringify(finalFingerprints)}.`,
      );
    }

    // Phase 1: Download and open the renamed revised chapter from the library UI after manual refresh.
    const setReadingStatusFilter = (targetStatus) => `(() => {
      const select = document.querySelector('[data-reading-status-filter]');
      if (!select || select.disabled) return false;
      if (select.value === ${JSON.stringify(targetStatus)}) return true;
      select.value = ${JSON.stringify(targetStatus)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return false;
    })()`;
    await waitFor('set reading status filter to all to reveal revised chapter card', () =>
      web.evaluate(setReadingStatusFilter('all')),
    );
    const downloadsBeforeRevised = fixture.downloads;
    await waitFor('open renamed revised chapter from library UI', () =>
      web.evaluate(click(`[aria-label^="Open ${revisedTitle},"]`)),
    );
    await waitFor(
      'revised chapter downloaded and opened in reader',
      async () =>
        fixture.downloads > downloadsBeforeRevised &&
        (await web.evaluate(`(${settledChapter(1)}) || (${settledChapter(2)})`)) &&
        (await web.evaluate(`(${chapterIsolated(1)}) || (${chapterIsolated(2)})`)),
    );
    await waitFor('return to library after opening revised chapter', async () => {
      if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
      await web.evaluate(click('[aria-label="Show reading controls"]'));
      return false;
    });
    await waitFor(
      'restore reading status filter to not-completed after revised chapter check',
      () => web.evaluate(setReadingStatusFilter('not-completed')),
    );

    // Phase 2: Enable mixedFormatSeries, download a .cbz-packaged chapter, open the extracted EPUB,
    // and verify local completion persists across library refresh without uploading remote progress.
    fixture.setMixedFormatSeries(true);
    try {
      const detailBeforeMixedRefresh = fixture.seriesDetailRequests;
      await waitFor('manual refresh for mixed-format series', () =>
        web.evaluate(click('[aria-label="Refresh library"]')),
      );
      await waitFor(
        'series-detail fetch for mixed-format series',
        () => fixture.seriesDetailRequests > detailBeforeMixedRefresh,
      );
      await waitFor('mixed-format Volume 1 card visible', () =>
        web.evaluate(
          `Boolean(document.querySelector(${JSON.stringify(`[aria-label^="Open ${mixedFormatVolumeOneTitle}"]`)}))`,
        ),
      );
      const cbzBeforeMixedDownload = fixture.cbzDownloads;
      const mixedUploadsBefore = fixture.uploads.filter((item) => item.chapterId === 4).length;
      await waitFor('download and open mixed-format .cbz chapter', () =>
        web.evaluate(click(`[aria-label^="Open ${mixedFormatVolumeOneTitle}"]`)),
      );
      await waitFor(
        'extracted EPUB opened from mixed-format .cbz archive',
        async () =>
          fixture.cbzDownloads > cbzBeforeMixedDownload &&
          (await web.evaluate(settledChapter(1))) &&
          (await web.evaluate(chapterIsolated(1))),
      );
      await turnUntilBookEnd(web);
      await waitFor('return to library after finishing mixed-format Volume 1', async () => {
        if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
        await web.evaluate(click('[aria-label="Show reading controls"]'));
        return false;
      });
      await waitFor('mixed-format Volume 1 hidden and Volume 2 selected for continuation', () =>
        web.evaluate(
          continueReadingNextVolume(mixedFormatVolumeTwoTitle, mixedFormatVolumeOneTitle),
        ),
      );
      const detailBeforeMixedVerifyRefresh = fixture.seriesDetailRequests;
      await waitFor('manual refresh to verify local mixed-format completion survives', () =>
        web.evaluate(click('[aria-label="Refresh library"]')),
      );
      await waitFor(
        'series-detail fetch settled after mixed-format refresh',
        async () =>
          fixture.seriesDetailRequests > detailBeforeMixedVerifyRefresh &&
          fixture.inFlightRequests === 0,
      );
      await waitFor(
        'mixed-format local completion persisted in SQLite across refresh',
        async () => {
          const res = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT pages, pages_read, multi_file_chapter, sync_progress FROM books WHERE series_id = 3 AND chapter_id = 4',
          values: [],
        })`);
          const row = Array.isArray(res?.values) ? res.values[0] : null;
          return (
            Number(row?.pages) > 0 &&
            Number(row?.pages_read) === Number(row?.pages) &&
            Number(row?.multi_file_chapter) === 1 &&
            Number(row?.sync_progress) === 0
          );
        },
      );
      const mixedUploadsAfter = fixture.uploads.filter((item) => item.chapterId === 4).length;
      if (mixedUploadsAfter !== mixedUploadsBefore) {
        throw new Error(
          `Expected zero progress uploads for multi-file chapter 4, received ${mixedUploadsAfter - mixedUploadsBefore}.`,
        );
      }
    } finally {
      fixture.setMixedFormatSeries(false);
    }

    // Phase 3: Seed divergent remote progress after an interrupted upload intent, verify the sync
    // conflict banner and review control appear, and complete conflict resolution.
    try {
      await waitFor('open secondary book for sync conflict check', () =>
        web.evaluate(click(`[aria-label^="Open ${secondaryTitle}"]`)),
      );
      await waitFor('settled Chapter 1 in secondary book for sync conflict check', () =>
        web.evaluate(settledChapter(1)),
      );
      const failedUploadsBefore = fixture.failedProgressUploads;
      fixture.setFailProgressUploads(true);
      await turnUntilChapter(web, 2);
      await waitFor('settled Chapter 2 in secondary book before conflict sync', () =>
        web.evaluate(settledChapter(2)),
      );
      await waitFor('return to library after queuing conflicted progress', async () => {
        if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
        await web.evaluate(click('[aria-label="Show reading controls"]'));
        return false;
      });
      const pendingSecondary = await waitFor(
        'failed secondary progress upload left a pending SQLite revision',
        async () => {
          if (
            fixture.failedProgressUploads <= failedUploadsBefore ||
            fixture.inFlightRequests > 0
          ) {
            return false;
          }
          const result = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
            database: 'turnleaf',
            statement: 'SELECT sq.book_id, rs.local_updated_at FROM sync_queue sq JOIN books b ON b.id = sq.book_id JOIN reading_state rs ON rs.book_id = sq.book_id WHERE b.series_id = 2 AND b.chapter_id = 3 AND rs.pending_sync = 1 AND sq.revision = rs.sync_revision AND sq.attempt_count > 0',
            values: [],
          })`);
          const row = Array.isArray(result?.values) ? result.values[0] : null;
          return row?.local_updated_at ? row : false;
        },
      );
      const secondaryRemoteXPath = '//body/p[1000]';
      const secondaryRemoteTimestamp = new Date(
        Math.max(Date.now(), Date.parse(String(pendingSecondary.local_updated_at))) + 60_000,
      ).toISOString();
      fixture.setRemoteProgress(3, {
        libraryId: 1,
        seriesId: 2,
        volumeId: 3,
        chapterId: 3,
        pageNum: 2,
        bookScrollId: secondaryRemoteXPath,
        lastModifiedUtc: secondaryRemoteTimestamp,
      });
      fixture.setFailProgressUploads(false);
      await waitFor('trigger sync to surface held conflict banner', () =>
        web.evaluate(`(() => {
          const retry = Array.from(document.querySelectorAll('button')).find(
            (button) => !button.disabled && button.textContent?.trim() === 'Retry sync',
          );
          if (retry) {
            retry.click();
            return true;
          }
          const refresh = document.querySelector('[aria-label="Refresh library"]');
          if (refresh && !refresh.disabled) {
            refresh.click();
            return true;
          }
          return false;
        })()`),
      );
      await waitFor(
        'sync conflict banner and review control visible for the secondary book',
        async () => {
          const hasReview = await web.evaluate(`Boolean(
          document.querySelector('[data-sync-conflict-banner]') &&
          Array.from(document.querySelectorAll('[data-review-conflict]')).some(
            (button) => button.getAttribute('data-review-conflict') === ${JSON.stringify(pendingSecondary.book_id)},
          )
        )`);
          if (hasReview) {
            const result = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
            database: 'turnleaf',
            statement: 'SELECT conflict_remote_json FROM sync_queue WHERE book_id = ? AND conflict_hold = 1',
            values: [${JSON.stringify(pendingSecondary.book_id)}],
          })`);
            const row = Array.isArray(result?.values) ? result.values[0] : null;
            if (typeof row?.conflict_remote_json === 'string') {
              const remote = JSON.parse(row.conflict_remote_json);
              if (
                remote.bookScrollId !== secondaryRemoteXPath ||
                remote.lastModifiedUtc !== secondaryRemoteTimestamp
              ) {
                throw new Error(
                  `Unexpected secondary conflict payload: ${row.conflict_remote_json}`,
                );
              }
              return true;
            }
          }
          await web.evaluate(`(() => {
          const retry = [...document.querySelectorAll('button')].find(
            (button) => !button.disabled && button.textContent?.trim() === 'Retry sync',
          );
          retry?.click();
        })()`);
          return false;
        },
      );
      await waitFor('open sync conflict review dialog', () =>
        web.evaluate(click('[data-review-conflict]')),
      );
      await waitFor('sync conflict dialog visible', () =>
        web.evaluate("Boolean(document.querySelector('#sync-conflict-title'))"),
      );
      await waitFor('resolve sync conflict by keeping this device position', () =>
        web.evaluate(`(() => {
          const dialog = document.querySelector('#sync-conflict-title')?.closest('[role="dialog"]');
          const button = Array.from(dialog?.querySelectorAll('button') ?? []).find(
            (candidate) =>
              !candidate.disabled &&
              (candidate.textContent?.trim() === "Keep this device's position" ||
                candidate.textContent?.trim() === 'Continue from this device'),
          );
          if (!button) return false;
          button.click();
          return true;
        })()`),
      );
      await waitFor('sync conflict banner dismissed and SQLite conflict_hold cleared', async () => {
        const uiCleared = await web.evaluate(
          "Boolean(!document.querySelector('#sync-conflict-title') && !document.querySelector('[data-sync-conflict-banner]'))",
        );
        if (!uiCleared) return false;
        const res = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT COUNT(*) AS count FROM sync_queue WHERE conflict_hold = 1',
          values: [],
        })`);
        const row = Array.isArray(res?.values) ? res.values[0] : null;
        return Number(row?.count ?? 0) === 0;
      });
    } finally {
      fixture.setFailProgressUploads(false);
      fixture.setRemoteProgress(3, null);
    }

    // Phase 4: Open RTL and vertical-rl EPUBs in Android WebView, turn pages, and verify restored
    // reading location after reload.
    fixture.setLayoutBooks(true);
    try {
      const detailBeforeLayoutRefresh = fixture.seriesDetailRequests;
      await waitFor('manual refresh for RTL and vertical-rl layout books', () =>
        web.evaluate(click('[aria-label="Refresh library"]')),
      );
      await waitFor(
        'series-detail fetch for layout books',
        () => fixture.seriesDetailRequests > detailBeforeLayoutRefresh,
      );
      for (const { bookTitle, expectedLayout } of [
        { bookTitle: rtlBookTitle, expectedLayout: 'rtl' },
        { bookTitle: verticalBookTitle, expectedLayout: 'vertical-rl' },
      ]) {
        await waitFor(`open ${expectedLayout} book from library`, () =>
          web.evaluate(click(`[aria-label^="Open ${bookTitle}"]`)),
        );
        await waitFor(`settled Chapter 1 in ${expectedLayout} book`, () =>
          web.evaluate(settledChapter(1)),
        );
        await waitFor(`${expectedLayout} layout applied in WebView frame`, () =>
          web.evaluate(`(() => {
            const frame = Array.from(document.querySelectorAll('iframe')).find(
              (candidate) => candidate.contentDocument?.querySelector('h1')?.textContent === 'Chapter 1',
            );
            const doc = frame?.contentDocument;
            const win = frame?.contentWindow;
            if (!doc || !win) return false;
            const bodyStyle = win.getComputedStyle(doc.body);
            const rootStyle = win.getComputedStyle(doc.documentElement);
            if (${JSON.stringify(expectedLayout)} === 'vertical-rl') {
              return (
                (bodyStyle.writingMode || '').toLowerCase().includes('vertical-rl') ||
                (rootStyle.writingMode || '').toLowerCase().includes('vertical-rl')
              );
            }
            return (
              bodyStyle.direction === 'rtl' ||
              rootStyle.direction === 'rtl' ||
              doc.documentElement.getAttribute('dir') === 'rtl'
            );
          })()`),
        );
        // Use Contents to reach the test passage. Page movement is checked below against
        // visible paragraph positions, which can change without advancing rounded progress.
        await jumpViaContents(web, 'Chapter 2');
        await waitFor(`settled Chapter 2 in ${expectedLayout} book`, () =>
          web.evaluate(settledChapter(2)),
        );
        await setReaderFontSize(web, 2, 34);
        const layoutStartPosition = await waitFor(
          `visible start position in ${expectedLayout} Chapter 2`,
          async () => {
            const position = await web.evaluate(chapterPosition(2));
            return position?.paragraphIndex > 0 &&
              position.progress !== null &&
              position.progress < 100
              ? position
              : false;
          },
        );
        await turnUntilMidChapter(web, 2, layoutStartPosition);
        const layoutSavedPosition = await waitForStableMidChapterPosition(
          web,
          2,
          layoutStartPosition,
          { layout: expectedLayout },
        );
        await web.evaluate(
          'window.__turnleafLayoutReloadMarker = true; window.location.reload(); true',
        );
        await waitFor(`${expectedLayout} reload navigation`, () =>
          web.evaluate('window.__turnleafLayoutReloadMarker !== true'),
        );
        await web.evaluate(installCspMonitor);
        await waitFor(`reopen ${expectedLayout} book after reload`, () =>
          web.evaluate(click(`[aria-label^="Open ${bookTitle}"]`)),
        );
        await waitFor(`restored Chapter 2 in ${expectedLayout} book after reload`, () =>
          web.evaluate(settledChapter(2)),
        );
        await waitForStableChapterPosition(web, 2, layoutSavedPosition, {
          layout: expectedLayout,
        });
        await waitFor(`return to library after ${expectedLayout} verification`, async () => {
          if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
          await web.evaluate(click('[aria-label="Show reading controls"]'));
          return false;
        });
      }
    } finally {
      fixture.setLayoutBooks(false);
    }

    // Phase 5: Verify multi-EPUB CBZ chapter download extracts and opens the primary EPUB while staging its sibling.
    fixture.setMultiEpubSeries(true);
    try {
      const downloadsBeforeMultiEpub = fixture.downloads;
      await waitFor('refresh library for multi-EPUB CBZ series', () =>
        web.evaluate(click('[aria-label="Refresh library"]')),
      );
      const multiEpubPrimaryOpenSelector = `[aria-label^="Open ${multiEpubChapterTitle} (Volume-01)"]`;
      await waitFor(
        'multi-EPUB primary book card settled',
        async () =>
          fixture.inFlightRequests === 0 &&
          (await web.evaluate(
            `Boolean(document.querySelector(${JSON.stringify(multiEpubPrimaryOpenSelector)}))`,
          )),
      );
      await waitFor('open multi-EPUB primary book from CBZ archive', () =>
        web.evaluate(click(multiEpubPrimaryOpenSelector)),
      );
      await waitFor('multi-EPUB primary chapter 1 opened', () => web.evaluate(settledChapter(1)));
      await waitFor('multi-EPUB primary chapter 1 isolated', () =>
        web.evaluate(chapterIsolated(1)),
      );
      await waitFor('multi-EPUB primary chapter 1 styled', () => web.evaluate(styledChapter(1)));
      if (fixture.downloads <= downloadsBeforeMultiEpub) {
        throw new Error('Expected multi-EPUB CBZ chapter transfer to complete.');
      }
      await waitFor('return to library after opening multi-EPUB primary', async () => {
        if (await web.evaluate(click('[aria-label="Back to library"]'))) return true;
        await web.evaluate(click('[aria-label="Show reading controls"]'));
        return false;
      });
      await waitFor(
        'multi-EPUB primary and sibling persisted as downloaded in SQLite',
        async () => {
          const books = await web.evaluate(`Capacitor.Plugins.CapacitorSQLite.query({
          database: 'turnleaf',
          statement: 'SELECT file_id, download_path, download_status FROM books WHERE series_id = 6 AND chapter_id = 8 ORDER BY file_id ASC',
          values: [],
        })`);
          const rows = Array.isArray(books?.values) ? books.values : [];
          return (
            rows.length === 2 &&
            rows.every((row) => Boolean(row.download_path) && row.download_status === 'available')
          );
        },
      );
    } finally {
      fixture.setMultiEpubSeries(false);
    }

    assertNoHostileRequests(fixture, 'completing reconnect sync');
    assertRedirectIsolation(fixture);
    if (fixture.notFoundPaths.length > 0) {
      throw new Error(
        `Fixture returned unexpected 404 responses: ${fixture.notFoundPaths.join(', ')}.`,
      );
    }
    throwIfInterrupted();
    journeyPassed = true;
  } catch (error) {
    journeyError = error;
    if (deviceSerial) {
      const diagnostics = await collectProcessDiagnostics(adb, packageName);
      if (diagnostics) console.error(diagnostics);
    }
  } finally {
    const cleanup = [];
    if (pushedSafBackupDevicePath) {
      cleanup.push([
        'remove pushed SAF backup file from device',
        () => adb('shell', 'rm', '-f', pushedSafBackupDevicePath, '/sdcard/window_dump.xml'),
      ]);
    }
    if (pushedSafBackupLocalDir) {
      cleanup.push([
        'remove temporary local SAF backup directory',
        () => rmSync(pushedSafBackupLocalDir, { recursive: true, force: true }),
      ]);
    }
    if (previousAlwaysFinishActivities !== undefined) {
      cleanup.push([
        'restore always_finish_activities setting',
        async () => {
          if (!previousAlwaysFinishActivities || previousAlwaysFinishActivities === 'null') {
            await adb('shell', 'settings', 'delete', 'global', 'always_finish_activities');
          } else {
            await adb(
              'shell',
              'settings',
              'put',
              'global',
              'always_finish_activities',
              previousAlwaysFinishActivities,
            );
          }
        },
      ]);
    }
    if (previousCaptivePortalSettings) {
      cleanup.push([
        'restore captive portal settings',
        async () => {
          for (const [settingKey, previousValue] of previousCaptivePortalSettings) {
            if (!previousValue || previousValue === 'null') {
              await adb('shell', 'settings', 'delete', 'global', settingKey);
            } else {
              await adb('shell', 'settings', 'put', 'global', settingKey, previousValue);
            }
          }
        },
      ]);
    }
    if (disabledNetwork) {
      cleanup.push(['restore Wi-Fi', () => adb('shell', 'svc', 'wifi', 'enable')]);
      cleanup.push(['restore mobile data', () => adb('shell', 'svc', 'data', 'enable')]);
    }
    if (web) cleanup.push(['close WebView debugger', () => web.close()]);
    if (foreignTunnel) {
      cleanup.push([
        'remove foreign ADB reverse tunnel',
        () => adb('reverse', '--remove', foreignTunnel),
      ]);
    }
    if (tunnel)
      cleanup.push(['remove ADB reverse tunnel', () => adb('reverse', '--remove', tunnel)]);

    const failures = await runCleanup(cleanup);
    fixture?.close();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    if (failures.length) {
      cleanupError = new Error(
        `${journeyPassed ? 'Reading journey passed, but cleanup failed' : 'Android journey cleanup failed'}: ${failures.join('; ')}`,
      );
    }
  }

  if (journeyError) {
    if (cleanupError) console.error(cleanupError.message);
    throw journeyError;
  }
  if (cleanupError) throw cleanupError;
  console.log('Android reading journey passed: connect, download, read, restart offline, sync.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run().catch((error) => {
    console.error(error);
    process.exitCode ??= 1;
  });
}
