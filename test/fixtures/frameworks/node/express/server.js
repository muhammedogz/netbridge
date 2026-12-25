import axios from 'axios';
import express from 'express';

const { ORIGIN, PORT } = process.env;
const app = express();

app.get('/checkout', async (_req, res) => {
  const { data: first } = await axios.get(`${ORIGIN}/json?call=first`); // first
  const second = await fetch(`${ORIGIN}/json?call=second`); // second
  res.set('x-app', 'shop').json({ first, second: await second.json() });
});

app.listen(PORT);
