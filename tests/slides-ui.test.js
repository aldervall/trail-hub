import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderSlideCanvas } from '../public/js/slides-ui.js';

describe('image slides without an image', () => {
  for (const layout of ['image-split', 'image-full']) {
    it(`shows the upload hint in the empty box and the caption once below it (${layout})`, () => {
      const container = { style: {}, innerHTML: '' };
      renderSlideCanvas(container, { layout, title: 'Product', imageCaption: 'Dashboard overview' }, null);

      assert.equal(container.innerHTML.split('Dashboard overview').length - 1, 1);
      assert.match(container.innerHTML, /<div class="[^"]*sp-visual-empty"[^>]*>Upload a screenshot[^<]*<\/div>/);
      assert.match(container.innerHTML, /<div class="sp-caption">Dashboard overview<\/div>/);
    });
  }
});
