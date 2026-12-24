Component({
  properties: {
    store: { type: Object, value: {} },
    scene: { type: String, value: '' }
  },
  methods: {
    onStore() {
      const st = this.data.store || {};
      this.triggerEvent('storetap', { store: { sid: st.sid || '', name: st.name || '', platform: st.platform || '', city: st.city || '' } });
    },
    onPkg(e) {
      const id = e.currentTarget.dataset.id;
      if (!id) return;
      this.triggerEvent('pkgtap', { id });
    }
  }
});
