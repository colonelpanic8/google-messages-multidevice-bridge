{ pkgs, bridgePackage }:
let
  inherit (pkgs) lib;
  stubOptions =
    { lib, ... }:
    {
      options = {
        home.packages = lib.mkOption {
          type = lib.types.listOf lib.types.package;
          default = [ ];
        };
        home.profileDirectory = lib.mkOption {
          type = lib.types.str;
          default = "/test/profile";
        };
        xdg.dataHome = lib.mkOption {
          type = lib.types.str;
          default = "/test/data";
        };
        xdg.configFile = lib.mkOption {
          type = lib.types.attrsOf lib.types.anything;
          default = { };
        };
        systemd.user.services = lib.mkOption {
          type = lib.types.attrsOf lib.types.anything;
          default = { };
        };
        assertions = lib.mkOption {
          type = lib.types.listOf lib.types.anything;
          default = [ ];
        };
      };
    };
  evaluated = lib.evalModules {
    specialArgs = { inherit pkgs; };
    modules = [
      ./home-manager.nix
      stubOptions
      {
        config.services.google-messages-multidevice-bridge = {
          enable = true;
          package = bridgePackage;
          storageKeyPassEntry = "keys/a'b\"c\\d%t$HOME";
          apiTokenPassEntry = "tokens/bridge";
          instances.whatsapp = {
            enable = true;
            package = bridgePackage;
            network = "whatsapp";
            listen = "127.0.0.1:8788";
            storageKeyFile = "/run/secrets/wa-storage";
            apiTokenFile = "/run/secrets/wa-token";
          };
        };
      }
    ];
  };
  service = evaluated.config.systemd.user.services.google-messages-multidevice-bridge.Service;
  fileSecrets = lib.evalModules {
    specialArgs = { inherit pkgs; };
    modules = [
      ./home-manager.nix
      stubOptions
      {
        config.services.google-messages-multidevice-bridge = {
          enable = true;
          package = bridgePackage;
          storageKeyFile = "/run/agenix/storage-key";
          apiTokenFile = "/run/agenix/api-token";
          backup.enable = true;
          backup.keep = 3;
        };
      }
    ];
  };
  fileSecretsService =
    fileSecrets.config.systemd.user.services.google-messages-multidevice-bridge.Service;
  bothSecretSources = lib.evalModules {
    specialArgs = { inherit pkgs; };
    modules = [
      ./home-manager.nix
      stubOptions
      {
        config.services.google-messages-multidevice-bridge = {
          enable = true;
          package = bridgePackage;
          storageKeyPassEntry = "keys/storage";
          storageKeyFile = "/run/agenix/storage-key";
          apiTokenPassEntry = "tokens/bridge";
        };
      }
    ];
  };
  clientEvaluated = lib.evalModules {
    specialArgs = { inherit pkgs; };
    modules = [
      ./home-manager.nix
      stubOptions
      {
        config.services.google-messages-multidevice-bridge = {
          client.enable = true;
          client.package = bridgePackage;
        };
      }
    ];
  };
  clientPreseeded = lib.evalModules {
    specialArgs = { inherit pkgs; };
    modules = [
      ./home-manager.nix
      stubOptions
      {
        config.services.google-messages-multidevice-bridge = {
          client.enable = true;
          client.package = bridgePackage;
          client.bridgeUrl = "https://bridge.example.ts.net:8443";
          client.apiTokenPassEntry = "services/test/api-token";
        };
      }
    ];
  };
  cliEvaluated = lib.evalModules {
    specialArgs = { inherit pkgs; };
    modules = [
      ./home-manager.nix
      stubOptions
      {
        config.services.google-messages-multidevice-bridge = {
          client.bridgeUrl = "https://bridge.example.ts.net:8443";
          client.apiTokenFile = "/run/agenix/api-token";
          cli.enable = true;
          cli.package = bridgePackage;
          cli.profiles.whatsapp = {
            url = "https://bridge.example.ts.net:8444";
            tokenPassEntry = "tokens/whatsapp";
          };
        };
      }
    ];
  };
  cliConfig = builtins.fromJSON cliEvaluated.config.xdg.configFile."gmessages/config.json".text;
  nixosEvaluated = lib.evalModules {
    specialArgs = { inherit pkgs; };
    modules = [
      ./nixos.nix
      (
        { lib, ... }:
        {
          options = {
            systemd.services = lib.mkOption {
              type = lib.types.attrsOf lib.types.anything;
              default = { };
            };
            environment.etc = lib.mkOption {
              type = lib.types.attrsOf lib.types.anything;
              default = { };
            };
            environment.systemPackages = lib.mkOption {
              type = lib.types.listOf lib.types.package;
              default = [ ];
            };
            assertions = lib.mkOption {
              type = lib.types.listOf lib.types.anything;
              default = [ ];
            };
          };
          config.services.google-messages-multidevice-bridge = {
            client.enable = true;
            client.package = bridgePackage;
            instances.whatsapp = {
              enable = true;
              package = bridgePackage;
              network = "whatsapp";
              listen = "127.0.0.1:8788";
              storageKeyFile = "/run/secrets/wa-storage";
              apiTokenFile = "/run/secrets/wa-token";
              backup.enable = true;
            };
          };
        }
      )
    ];
  };
in
assert lib.hasInfix ''"keys/a'b\"c\\d%%t$$HOME"'' service.ExecStart;
assert lib.hasInfix ''"/test/data/google-messages-multidevice-bridge/bridge.db"'' service.ExecStart;
assert lib.hasInfix ''"--network" "whatsapp"''
  evaluated.config.systemd.user.services.google-messages-multidevice-bridge-whatsapp.Service.ExecStart;
assert lib.hasInfix "google-messages-multidevice-bridge-whatsapp/bridge.db"
  evaluated.config.systemd.user.services.google-messages-multidevice-bridge-whatsapp.Service.ExecStart;
assert service.UMask == "0077";
assert lib.hasInfix ''"--storage-key-file" "/run/agenix/storage-key"'' fileSecretsService.ExecStart;
assert lib.hasInfix ''"--api-token-file" "/run/agenix/api-token"'' fileSecretsService.ExecStart;
assert !(lib.hasInfix "pass-entry" fileSecretsService.ExecStart);
assert lib.hasInfix
  ''"--backup-dir" "/test/data/google-messages-multidevice-bridge/backups" "--backup-interval" "24h" "--backup-keep" "3"''
  fileSecretsService.ExecStart;
assert !(lib.hasInfix "--backup-dir" service.ExecStart);
assert builtins.all (a: a.assertion) fileSecrets.config.assertions;
# Two sources for one secret is ambiguous, so the module refuses it.
assert !(builtins.all (a: a.assertion) bothSecretSources.config.assertions);
assert service.Restart == "on-failure";
assert clientEvaluated.config.home.packages == [ bridgePackage ];
assert builtins.all (a: a.assertion) clientEvaluated.config.assertions;
# Preseed options wrap the package instead of installing it bare. The wrapped
# derivation is only compared here, never built by this check.
assert builtins.length clientPreseeded.config.home.packages == 1;
assert builtins.head clientPreseeded.config.home.packages != bridgePackage;
assert builtins.all (a: a.assertion) clientPreseeded.config.assertions;
# The default profile follows the client's preseeded bridge; tokens stay out.
assert
  cliConfig == {
    default_profile = "default";
    profiles = {
      default = {
        url = "https://bridge.example.ts.net:8443";
        token_file = "/run/agenix/api-token";
      };
      whatsapp = {
        url = "https://bridge.example.ts.net:8444";
        token_pass_entry = "tokens/whatsapp";
      };
    };
  };
assert cliEvaluated.config.home.packages == [ bridgePackage ];
assert nixosEvaluated.config.environment.systemPackages == [ bridgePackage ];
assert nixosEvaluated.config.environment.etc == { };
assert builtins.all (a: a.assertion) nixosEvaluated.config.assertions;
assert
  nixosEvaluated.config.systemd.services.google-messages-multidevice-bridge-whatsapp.serviceConfig.DynamicUser;
assert
  nixosEvaluated.config.systemd.services.google-messages-multidevice-bridge-whatsapp.serviceConfig.LoadCredential
  == [
    "storage-key:/run/secrets/wa-storage"
    "api-token:/run/secrets/wa-token"
  ];
# A backup directory inside the state directory stays writable under ProtectSystem.
assert
  nixosEvaluated.config.systemd.services.google-messages-multidevice-bridge-whatsapp.serviceConfig.ReadWritePaths
  == [ "-/var/lib/google-messages-multidevice-bridge-whatsapp/backups" ];
assert lib.hasInfix "google-messages-multidevice-bridge-whatsapp.service/storage-key"
  nixosEvaluated.config.systemd.services.google-messages-multidevice-bridge-whatsapp.serviceConfig.ExecStart;
pkgs.runCommand "bridge-home-manager-module-check" { } ''touch "$out"''
