import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const ts = require(path.join(repoRoot, 'extension', 'node_modules', 'typescript'));

async function loadMarkdownParser() {
  const parserPath = path.join(
    repoRoot,
    'extension',
    'src',
    'sidepanel',
    'MarkdownText',
    'markdownParser.ts'
  );
  const source = await fs.readFile(parserPath, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const dataUrl = `data:text/javascript;base64,${Buffer.from(outputText, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

test('parseMarkdownBlocks renders multi-bold tweet review without recursive /g regex hang', async () => {
  const { parseMarkdownBlocks } = await loadMarkdownParser();
  const tweetCritique = [
    "Globalement c'est clair et direct, mais il y a quelques petits ajustements qui le rendront plus fluide et plus propre :",
    '',
    '### Petits points à corriger',
    "- **Concordance des pronoms** : « Mettre **son** Kura » suivi de « à **vos** travaux » mélange le style impersonnel et le vouvoiement. Mieux vaut uniformiser (« Mettre **votre** Kura… » ou « Partager **votre** Kura… »).",
    '- **Expression un peu molle** : « **donner** des opportunités » → « **ouvrir** des opportunités » (ou « **créer** des opportunités ») est plus naturel en français.',
    '- **Majuscule** : `linktree` → **Linktree**.',
    "- **Aération** : ajouter une ligne vide entre l'accroche et le CTA rend le post plus lisible sur X.",
    '',
    '---',
    '',
    '### Propositions',
    '',
    '**Version très proche de la vôtre :**',
    '> Mettre votre Kura au bon endroit peut donner de la visibilité à vos travaux et vous ouvrir des opportunités !',
    '>',
    '> Si vous utilisez Linktree ou que bento.me vous manque, testez kura.page',
    '',
    '*(Et si vous tutoyez habituellement votre audience sur X, passez simplement en « ton Kura / tes travaux / tu utilises / teste ».)*',
  ].join('\n');

  const startMs = Date.now();
  const blocks = parseMarkdownBlocks(tweetCritique);
  const elapsedMs = Date.now() - startMs;

  assert.ok(elapsedMs < 200, `Expected fast parse, took ${elapsedMs}ms`);
  assert.ok(blocks.some((b) => b.type === 'heading' && b.level === 3));
  assert.ok(blocks.some((b) => b.type === 'ul' && b.items.length === 4));
  assert.ok(blocks.some((b) => b.type === 'hr'));
  assert.ok(blocks.some((b) => b.type === 'quote' && b.lines.length === 3));
});

test('parseInlineTokens isolates nested tokens and caps deep marker nesting', async () => {
  const { parseInlineTokens, sanitizeHref } = await loadMarkdownParser();

  const nested = parseInlineTokens(
    '**bold with `code` and [inner](https://example.com)** and *italic* and [**link**](https://kura.page)'
  );
  assert.equal(nested[0].type, 'strong');
  assert.ok(nested[0].children.some((c) => c.type === 'code' && c.text === 'code'));
  assert.ok(nested[0].children.some((c) => c.type === 'link'));
  assert.ok(nested.some((n) => n.type === 'em'));
  const linkNode = nested.find((n) => n.type === 'link');
  assert.equal(linkNode?.href, 'https://kura.page/');
  assert.ok(linkNode?.children.some((c) => c.type === 'strong'));

  const pathological = `${'**'.repeat(18)}deep${'**'.repeat(18)}`;
  const startMs = Date.now();
  const bounded = parseInlineTokens(pathological);
  const elapsedMs = Date.now() - startMs;
  assert.ok(elapsedMs < 50);
  assert.ok(bounded.length > 0);

  assert.equal(sanitizeHref('javascript:alert(1)'), null);
  assert.equal(sanitizeHref('https://dreambel.tech'), 'https://dreambel.tech/');
});

test('parseMarkdownBlocks never stalls on empty list items or edge markers', async () => {
  const { parseMarkdownBlocks } = await loadMarkdownParser();
  const tricky = [
    '-   ',
    '*   ',
    '1.   ',
    '2. Valid item',
    '   - Nested',
    '',
    '```js',
    'const x = 1;',
  ].join('\n');

  const blocks = parseMarkdownBlocks(tricky);
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['ol', 'ul', 'code']
  );
});

test('parseInlineTokens supports clickable file:// links and bare https:// URLs', async () => {
  const { parseInlineTokens, parseFileHref } = await loadMarkdownParser();

  const fileTokens = parseInlineTokens(
    'Fichiers : [unboxing_pixel_watch_vertical.mp4](file:///C:/Users/demo/Videos/My%20Post/unboxing_pixel_watch_vertical.mp4#L10-L20).'
  );
  const fileNode = fileTokens.find((n) => n.type === 'file');
  assert.ok(fileNode, 'Expected file inline node');
  assert.equal(
    fileNode.filePath,
    'C:/Users/demo/Videos/My Post/unboxing_pixel_watch_vertical.mp4'
  );
  assert.equal(fileNode.children[0].text, 'unboxing_pixel_watch_vertical.mp4');

  assert.equal(parseFileHref('file:///C:/dir/bad\x00file.mp4'), null);

  const bareUrlTokens = parseInlineTokens(
    'Voir https://kura.page/demo. Et aussi (https://example.com/a_(b)).'
  );
  const links = bareUrlTokens.filter((n) => n.type === 'link');
  assert.equal(links.length, 2);
  assert.equal(links[0].href, 'https://kura.page/demo');
  assert.equal(links[0].children[0].text, 'https://kura.page/demo');
  assert.equal(links[1].href, 'https://example.com/a_(b)');
  assert.equal(links[1].children[0].text, 'https://example.com/a_(b)');
});
