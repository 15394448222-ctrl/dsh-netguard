window.__ModuleLoader__.load({
  id: 'dsh-netguard-mini',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    function MiniPanel() { return h('div', { style: { padding: 16 } }, 'mini ok') }
    function apply(ctx) {
      const slots = ctx.get('slots')
      if (!slots) return
      slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: 'netguard-mini', order: 59, label: 'Mini' }, () => h('span', null, 'M')))
      slots.inject('main', () => slots.register({ name: 'main', key: 'netguard-mini' }, MiniPanel))
    }
    return { apply, inject: ['desktopWorkbenches', 'slots'] }
  },
})
