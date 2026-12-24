const COLORS = {
  white: 1, brand: 1, deep: 1, ink: 1, ink2: 1, muted: 1, tabgray: 1, gray: 1,
  blue: 1, blueDeep: 1, green: 1, greenDeep: 1, gold: 1, goldDeep: 1,
  purple: 1, purpleDeep: 1, red: 1, redDeep: 1, orange: 1, pink: 1, teal: 1,
  teal2: 1, blue2: 1, orange2: 1, gold2: 1, blue3: 1, purple2: 1, brown: 1
};

Component({
  properties: {
    name: { type: String, value: 'info' },
    color: { type: String, value: 'ink2' },
    size: { type: Number, value: 36 }
  },
  data: { src: '' },
  observers: {
    'name, color': function (name, color) {
      const c = COLORS[color] ? color : 'ink2';
      this.setData({ src: '/assets/icons/' + c + '/' + (name || 'info') + '.svg' });
    }
  },
  lifetimes: {
    attached() {
      const c = COLORS[this.data.color] ? this.data.color : 'ink2';
      this.setData({ src: '/assets/icons/' + c + '/' + (this.data.name || 'info') + '.svg' });
    }
  }
});
