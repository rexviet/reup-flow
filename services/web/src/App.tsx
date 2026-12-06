import { useEffect, useState } from 'react';
import { AppShell, type Route } from './components/AppShell';
import { DashboardPage } from './dashboard/DashboardPage';
import { VideoDetail } from './dashboard/VideoDetail';
import { OutfitPage } from './outfit/OutfitPage';
import { MatchReview } from './products/MatchReview';
import { ProductsPage } from './products/ProductsPage';

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/**
 * `#/video/<aweme>` is the detail page, `#/products` the product suggestions, `#/products/match/<uuid>`
 * the review of one Douyin match request, `#/outfit` the outfit-change projects and `#/outfit/<uuid>`
 * one of them; anything else is the dashboard. Hash routing keeps nginx config out of it.
 */
export function routeFromHash(hash: string): Route {
  const video = /^#\/video\/(\d{1,32})$/.exec(hash);
  if (video) return { page: 'video', awemeId: video[1] };
  if (hash === '#/products') return { page: 'products' };
  const match = new RegExp(`^#/products/match/(${UUID})$`).exec(hash);
  if (match) return { page: 'match', matchId: match[1] };
  if (hash === '#/outfit') return { page: 'outfit' };
  const outfit = new RegExp(`^#/outfit/(${UUID})$`).exec(hash);
  if (outfit) return { page: 'outfit', projectId: outfit[1].toLowerCase() };
  return { page: 'dashboard' };
}

function Page({ route }: { route: Route }) {
  switch (route.page) {
    case 'video':
      return <VideoDetail key={route.awemeId} awemeId={route.awemeId} />;
    case 'products':
      return <ProductsPage />;
    case 'match':
      return <MatchReview key={route.matchId} matchId={route.matchId} />;
    case 'outfit':
      return <OutfitPage projectId={route.projectId} />;
    default:
      return <DashboardPage />;
  }
}

export default function App() {
  const [route, setRoute] = useState<Route>(() => routeFromHash(window.location.hash));

  useEffect(() => {
    const onHash = () => setRoute(routeFromHash(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  return (
    <AppShell route={route}>
      <Page route={route} />
    </AppShell>
  );
}
