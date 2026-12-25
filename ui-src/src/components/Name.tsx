import { nameParts } from '../rowText';

/** The name of a call and its host on one line, for the waterfall of a request. */
export function UrlCell({ url, gql, inbound }: { url: string; gql?: string[]; inbound?: boolean }) {
  const [name, host] = nameParts({ url, gql, inbound });
  const type = gql?.[0].split(' ')[0];
  return (
    <>
      {type && type !== 'query' && <span className={`tag gql ${type}`}>{type === 'subscription' ? 'sub' : type}</span>}
      <span className="name">{name}</span>
      {host && <span className="host">{host}</span>}
    </>
  );
}
