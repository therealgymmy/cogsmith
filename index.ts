import { registerRootComponent } from 'expo';
import { createElement } from 'react';
import App from './App';
import { ErrorBoundary } from './src/ErrorBoundary';

function Root() {
  return createElement(ErrorBoundary, null, createElement(App));
}

registerRootComponent(Root);
