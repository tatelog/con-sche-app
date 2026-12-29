import { Outlet } from 'react-router-dom';
import { LocaleProvider } from '@/i18n';

export default function PublicLayout() {
  return (
    <LocaleProvider>
      <div className="min-h-screen bg-gradient-to-br from-primary-50 via-primary-100 to-primary-200">
        <Outlet />
      </div>
    </LocaleProvider>
  );
}
