import { Routes } from '@angular/router';
import { AuthErrorPage } from './auth-error-page';
import { LandingPage } from './landing.page';
import { CallComponent } from './pages/call/call.component';

export const routes: Routes = [
  { path: '', component: LandingPage, pathMatch: 'full' },
  { path: 'auth/error', component: AuthErrorPage },
  { path: 'call', component: CallComponent },
];
