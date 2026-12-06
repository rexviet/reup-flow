import { useEffect, useState } from 'react';
import { AppShell, type Route } from './components/AppShell';
import { DashboardPage } from './dashboard/DashboardPage';
import { VideoDetail } from './dashboard/VideoDetail';
import { OutfitPage } from './outfit/OutfitPage';
import { NotificationsPage } from './notifications/NotificationsPage';
import { MatchReview } from './products/MatchReview';
import { ProductsPage } from './products/ProductsPage';

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/** `#/?channel=<sec_user_id>` (a channel notification) points the dashboard at that channel. */
function dashboardRoute(hash: string): Route {
  const query = /^#\/\?(.*)$/.exec(hash);
  const channel = query ? new URLSearchParams(query[1]).get('channel') : null;
  return channel ? { page: 'dashboard', channel } : { page: 'dashboard' };
}

/**
 * `#/video/<aweme>` is the detail page, `#/notifications` every notification, `#/products` the
 * product suggestions, `#/products/match/<uuid>` the review of one Douyin match request, `#/outfit`
 * the outfit-change projects and `#/outfit/<uuid>` one of them; anything else is the dashboard.
 * Hash routing keeps nginx config out of it.
 */
export function routeFromHash(hash: string): Route {
  const video = /^#\/video\/(\d{1,32})$/.exec(hash);
  if (video) return { page: 'video', awemeId: video[1] };
  if (hash === '#/notifications') return { page: 'notifications' };
  if (hash === '#/products') return { page: 'products' };
  const match = new RegExp(`^#/products/match/(${UUID})$`).exec(hash);
  if (match) return { page: 'match', matchId: match[1] };
  if (hash === '#/outfit') return { page: 'outfit' };
  const outfit = new RegExp(`^#/outfit/(${UUID})$`).exec(hash);
  if (outfit) return { page: 'outfit', projectId: outfit[1].toLowerCase() };
  return dashboardRoute(hash);
}

function Page({ route }: { route: Route }) {
  switch (route.page) {
    case 'video':
      return <VideoDetail key={route.awemeId} awemeId={route.awemeId} />;
    case 'notifications':
      return <NotificationsPage />;
    case 'products':
      return <ProductsPage />;
    case 'match':
      return <MatchReview key={route.matchId} matchId={route.matchId} />;
    case 'outfit':
      return <OutfitPage projectId={route.projectId} />;
    default:
      return <DashboardPage channel={route.channel} />;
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
