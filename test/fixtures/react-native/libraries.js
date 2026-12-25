/** Calls through the libraries that apps use. Loaded before calls.js, by a project that has them. */
const { ORIGIN } = globalThis;

globalThis.moreSteps = {
  async axiosPost() {
    const axios = require('axios').default;
    const res = await axios.post(`${ORIGIN}/echo?n=10`, { a: 1 });
    return [res.status, res.data];
  },
  async axiosInstance() {
    const api = require('axios').default.create({ baseURL: `${ORIGIN}/`, headers: { 'X-App': 'shop' } });
    const [one, two] = await Promise.all([api.get('/json', { params: { n: 11 } }), api({ url: 'terse', params: { n: 12 } })]);
    return [one.data, two.data];
  },
  async tanstackQuery() {
    const { QueryClient } = require('@tanstack/react-query');
    const client = new QueryClient();
    return client.fetchQuery({ queryKey: ['products'], queryFn: async () => (await fetch(`${ORIGIN}/json?n=13`)).json() });
  },
  async apollo() {
    const { ApolloClient, HttpLink, InMemoryCache, gql } = require('@apollo/client');
    const client = new ApolloClient({ link: new HttpLink({ uri: `${ORIGIN}/echo?n=14` }), cache: new InMemoryCache() });
    const query = gql('query Products { products { name } }');
    // The origin only echoes: that is no answer for Apollo.
    return client.query({ query }).then(() => 'answered', () => 'no answer');
  },
};
