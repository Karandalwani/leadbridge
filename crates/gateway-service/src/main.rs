//! `leadbridge-gateway` binary entrypoint supporting Windows SCM (`run`, `install`,
//! `repair`, `uninstall`, `prepare-dirs`) and non-privileged `--console` dev mode.

mod config;
mod dpapi;
mod ipc;
mod netwatch;
mod proc;
mod service;
mod tunnel;

use clap::{Parser, Subcommand};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(name = "leadbridge-gateway", version, about = "LeadBridge local gateway & Yamux service")]
struct Cli {
    /// Alias to run interactively in console mode without Windows SCM
    #[arg(long)]
    console: bool,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum Commands {
    /// Run inside Windows Service Control Manager (SCM)
    Run,
    /// Run interactively in console mode (no Administrator/UAC required)
    Console,
    /// Register LeadBridgeGateway Windows Service
    Install,
    /// Reinstall and start LeadBridgeGateway Windows Service
    Repair,
    /// Stop and remove LeadBridgeGateway Windows Service
    Uninstall,
    /// Prepare ProgramData directories
    PrepareDirs,
}

fn init_logging() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt().with_env_filter(filter).try_init();
}

fn run_gateway_runtime(service_mode: bool, shutdown: CancellationToken) {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime init");

    rt.block_on(async move {
        let data_dir = config::resolve_data_dir(service_mode);
        if let Err(e) = config::ensure_data_dir(&data_dir) {
            tracing::error!(error = %e, "Failed to initialize data directory");
            return;
        }
        let dev_mode = std::env::var("GATEWAY_DEV_MODE")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(!service_mode);

        let (controller, ctrl_task) = tunnel::controller::start_controller(data_dir, shutdown.clone());
        let pipe_ctrl = controller.clone();
        let pipe_shutdown = shutdown.clone();

        let pipe_task = tokio::spawn(async move {
            if let Err(e) = ipc::pipe::serve_named_pipe(pipe_ctrl, dev_mode, pipe_shutdown).await {
                tracing::error!(error = %e, "Named pipe server failed");
            }
        });

        #[cfg(windows)]
        let _net_watcher = match netwatch::NetworkWatcher::start() {
            Ok((watcher, mut rx)) => {
                let net_ctrl = controller.clone();
                let net_shutdown = shutdown.clone();
                tokio::spawn(async move {
                    let mut last_wake = tokio::time::Instant::now()
                        .checked_sub(std::time::Duration::from_secs(5))
                        .unwrap_or_else(tokio::time::Instant::now);
                    loop {
                        tokio::select! {
                            _ = net_shutdown.cancelled() => break,
                            ev = rx.recv() => {
                                let Some(ev) = ev else { break };
                                if last_wake.elapsed() >= std::time::Duration::from_millis(750) {
                                    last_wake = tokio::time::Instant::now();
                                    tracing::info!(event = ?ev, "OS network change detected; waking tunnel controller");
                                    net_ctrl.notify_network_change();
                                }
                            }
                        }
                    }
                });
                Some(Arc::new(watcher))
            }
            Err(e) => {
                tracing::warn!(error = %e, "Could not start Windows IP Helper network watcher");
                None
            }
        };

        if !service_mode {
            let sig_shutdown = shutdown.clone();
            tokio::spawn(async move {
                let _ = tokio::signal::ctrl_c().await;
                tracing::info!("Ctrl+C received, shutting down leadbridge-gateway");
                sig_shutdown.cancel();
            });
        }

        let _ = tokio::join!(ctrl_task, pipe_task);
    });
}

fn main() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    init_logging();
    let cli = Cli::parse();

    if cli.console {
        run_gateway_runtime(false, CancellationToken::new());
        return;
    }

    match cli.command.unwrap_or(Commands::Console) {
        Commands::Run => {
            if let Err(e) = service::run_windows_service(|token| run_gateway_runtime(true, token)) {
                tracing::error!(error = %e, "Windows service execution failed");
                std::process::exit(1);
            }
        }
        Commands::Console => {
            run_gateway_runtime(false, CancellationToken::new());
        }
        Commands::Install => {
            let exe = std::env::current_exe().expect("current_exe");
            if let Err(e) = service::install_service(&exe) {
                eprintln!("install failed: {e}");
                std::process::exit(1);
            }
            println!("Installed Windows service {}", service::SERVICE_NAME);
        }
        Commands::Repair => {
            let exe = std::env::current_exe().expect("current_exe");
            if let Err(e) = service::repair_service(&exe) {
                eprintln!("repair failed: {e}");
                std::process::exit(1);
            }
            println!("Repaired and started {}", service::SERVICE_NAME);
        }
        Commands::Uninstall => {
            if let Err(e) = service::uninstall_service() {
                eprintln!("uninstall failed: {e}");
                std::process::exit(1);
            }
            println!("Uninstalled Windows service {}", service::SERVICE_NAME);
        }
        Commands::PrepareDirs => match service::prepare_dirs() {
            Ok(dir) => println!("Prepared directory: {}", dir.display()),
            Err(e) => {
                eprintln!("prepare-dirs failed: {e}");
                std::process::exit(1);
            }
        },
    }
}
