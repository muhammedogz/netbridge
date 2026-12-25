import { api, post } from '../../lib/api.js';

export async function ask() {
  await api('llm.shop.test/v1/chat', post({
    model: 'shop-chat',
    stream: true,
    messages: [
      { role: 'system', content: 'You answer questions about the products of an outdoor shop.' },
      { role: 'user', content: 'Is the trail jacket waterproof?' },
    ],
  }));
}
