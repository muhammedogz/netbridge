import { createFileRoute } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';

interface Answer {
  route: string;
}

const getShop = createServerFn().handler(async () => {
  const { ORIGIN } = process.env;
  const first: Answer = await (await fetch(`${ORIGIN}/json?call=first`)).json(); // first
  const second: Answer = await (await fetch(`${ORIGIN}/json?call=second`)).json(); // second
  return { app: 'shop', shop: { first, second } };
});

export const Route = createFileRoute('/shop')({ loader: () => getShop(), component: Shop });

function Shop() {
  const { app, shop } = Route.useLoaderData();
  return (
    <pre id="shop" data-app={app}>
      {JSON.stringify(shop)}
    </pre>
  );
}
