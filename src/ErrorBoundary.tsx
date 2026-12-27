import { Component, type ReactNode } from 'react';
import { classifyError } from './telemetry';
import { telemetry, track } from './telemetryRuntime';
import { Pressable, StyleSheet, Text, View } from 'react-native';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error): void {
    // Error name + classified code only; raw messages can carry
    // device names/ids and are blocked server-side anyway.
    track({
      type: 'error.boundary',
      severity: 'error',
      props: {
        errorName: error.name,
        errorCode: classifyError(error.message),
      },
    });
    telemetry.persistNow();
    void telemetry.flush('error');
  }

  render() {
    if (this.state.error) {
      return (
        <View style={styles.container}>
          <Text style={styles.title}>Something broke</Text>
          <Text style={styles.message}>{this.state.error.message}</Text>
          <Pressable
            style={styles.button}
            onPress={() => this.setState({ error: null })}
          >
            <Text style={styles.buttonText}>Try again</Text>
          </Pressable>
        </View>
      );
    }
    return this.props.children;
  }
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0B0B12',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
    gap: 16,
  },
  title: { color: '#F5F7FA', fontSize: 24, fontWeight: '700' },
  message: { color: '#9AA7B8', fontSize: 15, textAlign: 'center' },
  button: {
    backgroundColor: '#FF5A7A',
    borderRadius: 14,
    paddingHorizontal: 28,
    paddingVertical: 14,
  },
  buttonText: { color: '#FFFFFF', fontSize: 16, fontWeight: '600' },
});
