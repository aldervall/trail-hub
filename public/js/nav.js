// The one list of pages. The sidebar, page header and links to pages all read it.
// `primary` and `more` name actions defined in app.js.
export const PAGES = [
  { id: 'graph', group: 'Knowledge', label: 'Memory graph', icon: 'graph', hint: 'See how memories, repos and rules connect. Click anything for details.', primary: 'memory.new', more: ['graph.freeze', 'graph.fit', 'divider', 'tv.map', 'tv.link', 'tv.pair'] },
  { id: 'memories', group: 'Knowledge', label: 'Memories & skills', icon: 'memory', hint: 'What your coding agents know about this project.', primary: 'memory.new', more: [] },
  { id: 'brand', group: 'Create', label: 'Brand kit', icon: 'brand', hint: 'Colors, fonts and voice used by agents and slides.', primary: 'brand.save', more: ['brand.present', 'brand.edit', 'brand.export', 'divider', 'brand.sync'] },
  { id: 'slides', group: 'Create', label: 'Slide studio', icon: 'slides', hint: 'Make and present decks in your brand.', primary: 'deck.save', more: ['deck.present', 'deck.export', 'deck.new', 'deck.sync', 'divider', 'slide.add', 'slide.up', 'slide.down', 'slide.copy', 'slide.delete', 'divider', 'deck.delete'] },
  { id: 'integrations', group: 'Connect', label: 'GitHub & tools', icon: 'tools', hint: 'GitHub issue creation, code reviews, and tools for AI.', more: [] },
  { id: 'connect', group: 'Connect', label: 'Devices', icon: 'device', hint: 'Connect machines and manage their access.', primary: 'device.connect', more: ['tv.pair'] },
  { id: 'ai', group: 'Connect', label: 'AI providers', icon: 'ai', hint: 'Which AI writes slides, and which works in the background.', primary: 'ai.add', more: [] },
  { id: 'team', group: 'Connect', label: 'Teams', icon: 'team', hint: 'Who can see your projects.', more: [] },
];

export const PROJECT_MENU = ['project.new', 'project.repos', 'divider', 'project.delete'];
export const ACCOUNT_MENU = ['tv.pair', 'account.connect', 'divider', 'account.logout'];

export const pageById = (id) => PAGES.find((p) => p.id === id);
