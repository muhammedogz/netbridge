import { Injectable } from '@nestjs/common';
import axios from 'axios';

interface Answer {
  route: string;
}

export const APP = 'shop';
const { ORIGIN } = process.env;

@Injectable()
export class AppService {
  async checkout() {
    const { data: first } = await axios.get<Answer>(`${ORIGIN}/json?call=first`); // first
    const second = await fetch(`${ORIGIN}/json?call=second`); // second
    return { first, second: (await second.json()) as Answer };
  }
}
